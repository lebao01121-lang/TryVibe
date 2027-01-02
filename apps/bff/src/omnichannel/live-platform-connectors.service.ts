import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  createApiErrorResponse,
  ErrorCode,
  ExternalMarketplacePlatform,
  OmnichannelConnectorMode,
  OmnichannelConnectorRouteSlug,
  OmnichannelPlatform,
  OmnichannelPlatformConnectorStatusSchema,
  ProbeOmnichannelConnectorResponseSchema,
  type ExternalMarketplacePlatform as ExternalMarketplacePlatformValue,
  type OmnichannelConnectorLastProbeSummary,
  type OmnichannelConnectorRouteSlug as OmnichannelConnectorRouteSlugValue,
  type OmnichannelPlatformConnectorStatus,
  type ProbeOmnichannelConnectorResponse,
  type UpdateOmnichannelConnectorsRequest,
} from '@atelier/contracts';
import { createLogger, type Logger } from '@atelier/observability';
import type { Request } from 'express';
import { HttpProxyService } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import {
  BFF_CONFIG_TOKEN,
  BFF_SERVICE_NAME,
  DEFAULT_OMNICHANNEL_META_GRAPH_API_VERSION,
  DEFAULT_OMNICHANNEL_SHOPEE_API_BASE_URL,
  DEFAULT_OMNICHANNEL_TIKTOK_API_BASE_URL,
  DEV_DEFAULT_INTERNAL_SERVICE_SECRET,
  DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET,
  DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN,
  DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY,
  DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY,
  DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET,
  DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID,
  DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET,
  isProductionRuntime,
  type BffConfig,
} from '../config/env';
import type {
  OutboundTransportRequest,
  OutboundTransportResult,
} from './outbound-delivery.service';

// ============================================================================
// Live Social & Marketplace HTTPS API Connectors & Hot .env Persistence Engine
// Platforms:
//   1. Facebook Messenger Graph API v21.0 (`graph.facebook.com`)
//   2. Zalo Official Account OpenAPI v3.0 + OAuth v4 Single-Flight Auto-Refresh
//      (`openapi.zalo.me` + `oauth.zaloapp.com`)
//   3. Shopee Open Platform v2 SellerChat (`partner.shopeemobile.com` / test-stable)
//   4. TikTok Shop Partner Customer Service 202309 (`open-api.tiktokglobalshop.com`)
// Security Invariants:
//   - Strict Anti-SSRF host allowlist (`http://127.0.0.1:<port>` permitted ONLY in test)
//   - HKDF-SHA256 + AES-256-GCM encrypted recipient routing map in Redis (7d TTL) + RAM LRU
//   - Fail-closed `MISSING_LIVE_API_CREDENTIALS` (503, non-retryable) on unconfigured live traffic
//   - Zero secret leakage in status responses, probe errors, or audit logs
// ============================================================================

export const OMNICHANNEL_CONNECTORS_ENV_FILE_PATH_TOKEN =
  'OMNICHANNEL_CONNECTORS_ENV_FILE_PATH_TOKEN';

export const LIVE_PLATFORM_HTTP_TIMEOUT_MS = 10_000;
export const OMNICHANNEL_RECIPIENT_REDIS_TTL_SECONDS = 604_800; // 7 days
export const MAX_RAM_RECIPIENT_ENTRIES = 5_000;
const MAX_RAM_SANDBOX_THREADS = 2_000;

export const ALLOWED_LIVE_PLATFORM_API_HOSTS: ReadonlySet<string> = new Set([
  'graph.facebook.com',
  'openapi.zalo.me',
  'oauth.zaloapp.com',
  'partner.shopeemobile.com',
  'partner.test-stable.shopeemobile.com',
  'open-api.tiktokglobalshop.com',
]);

export interface LivePlatformTestBaseUrlOverrides {
  metaGraphBaseUrl?: string;
  zaloOpenApiBaseUrl?: string;
  zaloOauthBaseUrl?: string;
  shopeeApiBaseUrl?: string;
  tiktokApiBaseUrl?: string;
}

interface InternalConnectorsState {
  publicWebhookBaseUrl: string;
  persistedInVault: boolean;
  facebookMessenger: {
    enabled: boolean;
    appId: string;
    appSecret: string;
    pageId: string;
    pageAccessToken: string;
    accessToken: string;
    refreshToken: string;
    webhookSecret: string;
    verifyToken: string;
    graphApiVersion: string;
    tokenExpiresAt: string | null;
    connectedAccountName: string | null;
    oauthConnectedAt: string | null;
  };
  zaloOa: {
    enabled: boolean;
    oaId: string;
    appId: string;
    appSecret: string;
    oaSecret: string;
    webhookSecret: string;
    verifyToken: string;
    accessToken: string;
    refreshToken: string;
    tokenExpiresAt: string | null;
    connectedAccountName: string | null;
    oauthConnectedAt: string | null;
  };
  shopeeShop: {
    enabled: boolean;
    partnerId: string;
    partnerKey: string;
    appId: string;
    appSecret: string;
    shopId: string;
    webhookSecret: string;
    verifyToken: string;
    accessToken: string;
    refreshToken: string;
    apiBaseUrl: string;
    tokenExpiresAt: string | null;
    connectedAccountName: string | null;
    oauthConnectedAt: string | null;
  };
  tiktokShop: {
    enabled: boolean;
    appKey: string;
    appId: string;
    appSecret: string;
    shopId: string;
    shopCipher: string;
    webhookSecret: string;
    verifyToken: string;
    accessToken: string;
    refreshToken: string;
    apiBaseUrl: string;
    tokenExpiresAt: string | null;
    connectedAccountName: string | null;
    oauthConnectedAt: string | null;
  };
}

interface EncryptedRamRecipientEntry {
  envelope: string;
  expiresAtMs: number;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isRealConfiguredValue(
  raw: string | undefined,
  devDefault?: string,
): boolean {
  if (!raw) {
    return false;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  if (devDefault !== undefined && trimmed === devDefault) {
    return false;
  }
  return true;
}

/**
 * Masks any secret, access token, refresh token, or app key so `0%` raw credentials
 * are ever exposed in Admin UI or API payloads.
 */
export function maskOmnichannelSecretHint(raw: string | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length <= 4) {
    return '••••';
  }
  if (trimmed.length <= 10) {
    return `••••${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

function scrubSecretsFromText(
  rawText: string,
  secretsToScrub: readonly string[],
): string {
  let out = rawText;
  for (const secret of secretsToScrub) {
    const trimmed = (secret ?? '').trim();
    if (trimmed.length >= 4 && out.includes(trimmed)) {
      out = out.split(trimmed).join('[REDACTED]');
    }
  }
  return out;
}

function isPrivateOrInternalIpOrHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === '0.0.0.0' ||
    lower === '[::]' ||
    lower === '[::1]' ||
    lower === '::' ||
    lower === '::1' ||
    lower === 'metadata.google.internal' ||
    lower.endsWith('.internal') ||
    lower.endsWith('.local')
  ) {
    return true;
  }
  if (lower.startsWith('[')) {
    return true;
  }
  const ipv4Match = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4Match) {
    return false;
  }
  const octets = [
    Number.parseInt(ipv4Match[1] ?? '0', 10),
    Number.parseInt(ipv4Match[2] ?? '0', 10),
    Number.parseInt(ipv4Match[3] ?? '0', 10),
    Number.parseInt(ipv4Match[4] ?? '0', 10),
  ];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a = 0, b = 0] = octets;
  if (a === 127 || a === 0 || a === 10) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  return false;
}

export function validatePublicWebhookBaseUrl(
  rawUrl: string,
  options: { nodeEnv?: string; appEnv?: string } = {},
): { ok: true; normalizedUrl: string } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: true, normalizedUrl: '' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      reason: 'Định dạng Địa chỉ nhận sự kiện (Webhook URL) không hợp lệ.',
    };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return {
      ok: false,
      reason:
        'Địa chỉ nhận sự kiện (Webhook URL) không được chứa thông tin xác thực trong URL.',
    };
  }

  if (parsed.search !== '' || parsed.hash !== '') {
    return {
      ok: false,
      reason:
        'Địa chỉ nhận sự kiện (Webhook URL) không được chứa tham số truy vấn hoặc dấu #.',
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname.endsWith('.')) {
    return {
      ok: false,
      reason: 'Tên miền của Địa chỉ nhận sự kiện (Webhook URL) không hợp lệ.',
    };
  }

  const isProd = isProductionRuntime(options.nodeEnv, options.appEnv);
  const isLocalDevHost = hostname === 'localhost' || hostname === '127.0.0.1';

  if (parsed.protocol === 'http:') {
    if (isProd || !isLocalDevHost) {
      return {
        ok: false,
        reason:
          'Địa chỉ nhận sự kiện (Webhook URL) bắt buộc sử dụng https:// (chỉ cho phép http://localhost trong môi trường phát triển nội bộ).',
      };
    }
  } else if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: 'Địa chỉ nhận sự kiện (Webhook URL) bắt buộc dùng giao thức https://.',
    };
  }

  if (!isLocalDevHost && isPrivateOrInternalIpOrHost(hostname)) {
    return {
      ok: false,
      reason:
        'Chặn kết nối nội bộ: Địa chỉ nhận sự kiện (Webhook URL) không được trỏ tới IP mạng riêng hoặc máy chủ nội bộ.',
    };
  }

  if (isProd && isLocalDevHost) {
    return {
      ok: false,
      reason:
        'Môi trường vận hành thật không cho phép Địa chỉ nhận sự kiện (Webhook URL) trỏ về localhost / 127.0.0.1.',
    };
  }

  const cleanPathname = parsed.pathname.replace(/\/+$/, '');
  const normalizedUrl = `${parsed.origin}${cleanPathname}`;
  return { ok: true, normalizedUrl };
}

/**
 * Shopee Open Platform v2 Shop-level HMAC-SHA256 signature:
 * `HMAC_SHA256_HEX(partnerKey, "${partnerId}${apiPath}${timestamp}${accessToken}${shopId}")`
 */
export function computeShopeeV2Sign(
  partnerKey: string,
  partnerId: string,
  apiPath: string,
  timestamp: number,
  accessToken: string,
  shopId: string,
): string {
  const baseString = `${partnerId}${apiPath}${timestamp}${accessToken}${shopId}`;
  return crypto
    .createHmac('sha256', Buffer.from(partnerKey, 'utf8'))
    .update(baseString, 'utf8')
    .digest('hex');
}

/**
 * TikTok Shop Partner API (`202309`) HMAC-SHA256 signature:
 * Sort query keys alphabetically (excluding `sign` and `access_token`),
 * `paramStr = sortedKeys.map(k => k + query[k]).join('')`,
 * `HMAC_SHA256_HEX(appSecret, "${appSecret}${apiPath}${paramStr}${bodyJson}${appSecret}")`.
 */
export function computeTikTokShop202309Sign(
  appSecret: string,
  apiPath: string,
  query: Readonly<Record<string, string>>,
  bodyJson = '',
): string {
  const sortedKeys = Object.keys(query)
    .filter((key) => key !== 'sign' && key !== 'access_token')
    .sort();
  const paramStr = sortedKeys.map((key) => `${key}${query[key] ?? ''}`).join('');
  const signPayload = `${appSecret}${apiPath}${paramStr}${bodyJson}${appSecret}`;
  return crypto
    .createHmac('sha256', Buffer.from(appSecret, 'utf8'))
    .update(signPayload, 'utf8')
    .digest('hex');
}

function formatEnvFileValue(rawValue: string): string {
  const sanitized = rawValue.replace(/[\r\n]+/g, '').trim();
  if (!sanitized) {
    return '';
  }
  if (/[\s#"']/.test(sanitized)) {
    const escaped = sanitized.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return sanitized;
}

/**
 * Atomically upserts ONLY the provided `OMNICHANNEL_*` keys into the target `.env` file,
 * preserving all other keys, comments, ordering, and line-ending style.
 */
export async function upsertOmnichannelEnvFile(
  envFilePath: string,
  updates: Readonly<Record<string, string>>,
): Promise<void> {
  const entries = Object.entries(updates);
  if (entries.length === 0) {
    return;
  }

  await fs.mkdir(path.dirname(envFilePath), { recursive: true });

  let existingContent = '';
  try {
    existingContent = await fs.readFile(envFilePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const eol = existingContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = existingContent.length > 0 ? existingContent.split(/\r?\n/) : [];
  const seenKeys = new Set<string>();

  const nextLines = lines.map((line) => {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    const key = match?.[1];
    if (!key || !(key in updates)) {
      return line;
    }
    seenKeys.add(key);
    return `${key}=${formatEnvFileValue(updates[key] ?? '')}`;
  });

  if (nextLines.length > 0 && nextLines[nextLines.length - 1] === '') {
    nextLines.pop();
  }

  const missingEntries = entries.filter(([key]) => !seenKeys.has(key));
  if (missingEntries.length > 0) {
    const hasSectionHeader = nextLines.some((line) =>
      line.includes('OMNICHANNEL LIVE SOCIAL & MARKETPLACE API CREDENTIALS'),
    );
    if (!hasSectionHeader) {
      if (nextLines.length > 0) {
        nextLines.push('');
      }
      nextLines.push(
        '# === OMNICHANNEL LIVE SOCIAL & MARKETPLACE API CREDENTIALS ===',
      );
    }
    for (const [key, val] of missingEntries) {
      nextLines.push(`${key}=${formatEnvFileValue(val)}`);
    }
  }

  const finalContent = `${nextLines.join(eol)}${eol}`;
  const tempPath = `${envFilePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fs.writeFile(tempPath, finalContent, 'utf8');
    await fs.rename(tempPath, envFilePath);
  } catch {
    await fs.unlink(tempPath).catch(() => undefined);
    await fs.writeFile(envFilePath, finalContent, 'utf8');
  }
}

function resolveDefaultWorkspaceEnvPath(): string {
  let current = __dirname;
  for (let i = 0; i < 6; i += 1) {
    const parent = path.dirname(current);
    if (path.basename(current) === 'apps') {
      return path.join(parent, '.env');
    }
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return path.resolve(__dirname, '../../../../.env');
}

function isRetryableHttpStatus(statusCode: number): boolean {
  return statusCode === 408 || statusCode === 429 || statusCode >= 500;
}

function sanitizeMetaGraphVersion(raw: string | undefined): string {
  const cleaned = (raw ?? '').trim();
  if (/^v\d+\.\d+$/.test(cleaned)) {
    return cleaned;
  }
  return DEFAULT_OMNICHANNEL_META_GRAPH_API_VERSION;
}

@Injectable()
export class LivePlatformConnectorsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);
  private readonly state: InternalConnectorsState;
  private readonly ramRecipients = new Map<string, EncryptedRamRecipientEntry>();
  private readonly knownSandboxThreads = new Set<string>();
  private readonly lastLiveInboundAt = new Map<
    ExternalMarketplacePlatformValue,
    string
  >();
  private readonly lastLiveOutboundAt = new Map<
    ExternalMarketplacePlatformValue,
    string
  >();
  private readonly lastProbeResults = new Map<
    ExternalMarketplacePlatformValue,
    OmnichannelConnectorLastProbeSummary
  >();
  private readonly refreshInFlightByPlatform = new Map<
    ExternalMarketplacePlatformValue,
    Promise<boolean>
  >();

  private zaloRefreshInFlight: Promise<string | null> | null = null;
  private autoRefreshTimer: NodeJS.Timeout | null = null;
  private testBaseUrlOverrides: LivePlatformTestBaseUrlOverrides = {};

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Optional()
    @Inject(OMNICHANNEL_CONNECTORS_ENV_FILE_PATH_TOKEN)
    private readonly envFilePathOverride?: string,
    @Optional()
    @Inject(HttpProxyService)
    private readonly proxy?: HttpProxyService,
  ) {
    const fbToken = (config.omnichannelMetaPageAccessToken ?? '').trim();
    const fbAppSecret = isRealConfiguredValue(
      config.omnichannelMetaAppSecret,
      DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET,
    )
      ? config.omnichannelMetaAppSecret!.trim()
      : '';
    const fbVerify = isRealConfiguredValue(
      config.omnichannelMetaVerifyToken,
      DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN,
    )
      ? config.omnichannelMetaVerifyToken!.trim()
      : '';

    const zaloAppId = isRealConfiguredValue(
      config.omnichannelZaloAppId,
      DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID,
    )
      ? config.omnichannelZaloAppId!.trim()
      : '';
    const zaloOaSecret = isRealConfiguredValue(
      config.omnichannelZaloOaSecret,
      DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET,
    )
      ? config.omnichannelZaloOaSecret!.trim()
      : '';
    const zaloAccess = (config.omnichannelZaloAccessToken ?? '').trim();
    const zaloRefresh = (config.omnichannelZaloRefreshToken ?? '').trim();

    const shpPartnerId = (config.omnichannelShopeePartnerId ?? '').trim();
    const shpPartnerKey = isRealConfiguredValue(
      config.omnichannelShopeePartnerKey,
      DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY,
    )
      ? config.omnichannelShopeePartnerKey!.trim()
      : '';
    const shpAccess = (config.omnichannelShopeeAccessToken ?? '').trim();

    const ttsAppKey = isRealConfiguredValue(
      config.omnichannelTiktokAppKey,
      DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY,
    )
      ? config.omnichannelTiktokAppKey!.trim()
      : '';
    const ttsAppSecret = isRealConfiguredValue(
      config.omnichannelTiktokAppSecret,
      DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET,
    )
      ? config.omnichannelTiktokAppSecret!.trim()
      : '';
    const ttsAccess = (config.omnichannelTiktokAccessToken ?? '').trim();

    this.state = {
      publicWebhookBaseUrl: (config.omnichannelPublicWebhookBaseUrl ?? '')
        .trim()
        .replace(/\/+$/, ''),
      persistedInVault: false,
      facebookMessenger: {
        enabled: Boolean(fbToken),
        appId: '',
        appSecret: fbAppSecret,
        pageId: (config.omnichannelMetaPageId ?? '').trim(),
        pageAccessToken: fbToken,
        accessToken: fbToken,
        refreshToken: '',
        webhookSecret: '',
        verifyToken: fbVerify,
        graphApiVersion: sanitizeMetaGraphVersion(
          config.omnichannelMetaGraphApiVersion,
        ),
        tokenExpiresAt: null,
        connectedAccountName: null,
        oauthConnectedAt: null,
      },
      zaloOa: {
        enabled: Boolean(zaloAccess || zaloRefresh),
        oaId: (config.omnichannelZaloOaId ?? '').trim(),
        appId: zaloAppId,
        appSecret: (config.omnichannelZaloAppSecret ?? '').trim(),
        oaSecret: zaloOaSecret,
        webhookSecret: '',
        verifyToken: '',
        accessToken: zaloAccess,
        refreshToken: zaloRefresh,
        tokenExpiresAt: null,
        connectedAccountName: null,
        oauthConnectedAt: null,
      },
      shopeeShop: {
        enabled: Boolean(shpAccess),
        partnerId: shpPartnerId,
        partnerKey: shpPartnerKey,
        appId: shpPartnerId,
        appSecret: shpPartnerKey,
        shopId: (config.omnichannelShopeeShopId ?? '').trim(),
        webhookSecret: '',
        verifyToken: '',
        accessToken: shpAccess,
        refreshToken: (config.omnichannelShopeeRefreshToken ?? '').trim(),
        apiBaseUrl: (
          config.omnichannelShopeeApiBaseUrl?.trim() ||
          DEFAULT_OMNICHANNEL_SHOPEE_API_BASE_URL
        ).replace(/\/+$/, ''),
        tokenExpiresAt: null,
        connectedAccountName: null,
        oauthConnectedAt: null,
      },
      tiktokShop: {
        enabled: Boolean(ttsAccess),
        appKey: ttsAppKey,
        appId: ttsAppKey,
        appSecret: ttsAppSecret,
        shopId: '',
        shopCipher: (config.omnichannelTiktokShopCipher ?? '').trim(),
        webhookSecret: '',
        verifyToken: '',
        accessToken: ttsAccess,
        refreshToken: '',
        apiBaseUrl: (
          config.omnichannelTiktokApiBaseUrl?.trim() ||
          DEFAULT_OMNICHANNEL_TIKTOK_API_BASE_URL
        ).replace(/\/+$/, ''),
        tokenExpiresAt: null,
        connectedAccountName: null,
        oauthConnectedAt: null,
      },
    };
  }

  async onModuleInit(): Promise<void> {
    if (this.isTestRuntime()) {
      return;
    }
    await this.hydrateFromVaultSnapshot('bff-startup-omni-hydrate').catch((err) => {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Non-fatal: deferred startup omnichannel vault hydration from auth-customer',
      );
    });
    this.autoRefreshTimer = setInterval(() => {
      void this.refreshExpiringTokensInBackground().catch(() => undefined);
    }, 5 * 60_000);
    this.autoRefreshTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.autoRefreshTimer) {
      clearInterval(this.autoRefreshTimer);
      this.autoRefreshTimer = null;
    }
  }

  private resolveAuthCustomerBaseUrl(): string {
    return (
      this.config.upstreams?.authCustomerUrl || 'http://127.0.0.1:4001'
    ).replace(/\/+$/, '');
  }

  /**
   * Pulls decrypted `omnichannel` runtime snapshot from `auth-customer` (`GET /v1/internal/agency-settings/runtime-snapshot`)
   * so saved AES-256-GCM DB credentials survive restarts with zero `.env` edits.
   */
  async hydrateFromVaultSnapshot(correlationId = 'omni-vault-hydrate'): Promise<boolean> {
    if (!this.proxy) {
      return false;
    }
    const url = `${this.resolveAuthCustomerBaseUrl()}/v1/internal/agency-settings/runtime-snapshot`;
    const res = await this.proxy.request({
      method: 'GET',
      url,
      correlationId,
      timeoutMs: 4_000,
      disableRetry: true,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });
    if (!res?.ok) {
      return false;
    }
    const root = asPlainRecord(res.body);
    const data = asPlainRecord(root?.data) ?? root;
    const omni = asPlainRecord(data?.omnichannel);
    if (!omni) {
      return false;
    }
    const versions = asPlainRecord(data?.versions);
    const omniVersion = Number(versions?.omnichannel ?? 0);
    this.applyRuntimeVaultConfig(omni, {
      persistedInVault: omniVersion > 0,
    });
    return true;
  }

  /**
   * Hot-applies decrypted `omnichannel` Vault configuration into `:4000` RAM + `BffConfig` (`0ms` restart).
   */
  applyRuntimeVaultConfig(
    omniRaw: Record<string, unknown>,
    options: { persistedInVault?: boolean } = {},
  ): void {
    const nested = asPlainRecord(omniRaw.connectorsUpdate);
    const src = nested ? { ...nested, ...omniRaw } : omniRaw;

    if (typeof src.publicWebhookBaseUrl === 'string') {
      const check = validatePublicWebhookBaseUrl(src.publicWebhookBaseUrl, {
        nodeEnv: this.config.nodeEnv,
        appEnv: this.config.appEnv,
      });
      if (check.ok && check.normalizedUrl) {
        this.state.publicWebhookBaseUrl = check.normalizedUrl;
        this.config.omnichannelPublicWebhookBaseUrl = check.normalizedUrl;
      }
    }

    const cleanNonMasked = (v: unknown): string | undefined => {
      if (typeof v !== 'string') return undefined;
      const t = v.trim();
      return t && !t.startsWith('••••') ? t : undefined;
    };

    const fb = asPlainRecord(src.facebookMessenger);
    if (fb) {
      if (typeof fb.enabled === 'boolean') this.state.facebookMessenger.enabled = fb.enabled;
      const appId = cleanNonMasked(fb.appId);
      if (appId) this.state.facebookMessenger.appId = appId;
      const appSecret = cleanNonMasked(fb.appSecret);
      if (appSecret) this.state.facebookMessenger.appSecret = appSecret;
      const pageId = cleanNonMasked(fb.pageId);
      if (pageId) {
        this.state.facebookMessenger.pageId = pageId;
        this.config.omnichannelMetaPageId = pageId;
      }
      const pageToken = cleanNonMasked(fb.pageAccessToken) ?? cleanNonMasked(fb.accessToken);
      if (pageToken) {
        this.state.facebookMessenger.pageAccessToken = pageToken;
        this.config.omnichannelMetaPageAccessToken = pageToken;
      }
      const userAccess = cleanNonMasked(fb.accessToken);
      if (userAccess) this.state.facebookMessenger.accessToken = userAccess;
      const refresh = cleanNonMasked(fb.refreshToken);
      if (refresh) this.state.facebookMessenger.refreshToken = refresh;
      const webhookSecret = cleanNonMasked(fb.webhookSecret);
      if (webhookSecret) this.state.facebookMessenger.webhookSecret = webhookSecret;
      const effectiveMetaSigSecret =
        this.state.facebookMessenger.webhookSecret ||
        this.state.facebookMessenger.appSecret;
      if (effectiveMetaSigSecret) {
        this.config.omnichannelMetaAppSecret = effectiveMetaSigSecret;
      }
      const verifyToken = cleanNonMasked(fb.verifyToken);
      if (verifyToken) {
        this.state.facebookMessenger.verifyToken = verifyToken;
        this.config.omnichannelMetaVerifyToken = verifyToken;
      }
      if (typeof fb.graphApiVersion === 'string' && fb.graphApiVersion.trim()) {
        this.state.facebookMessenger.graphApiVersion = sanitizeMetaGraphVersion(fb.graphApiVersion);
        this.config.omnichannelMetaGraphApiVersion = this.state.facebookMessenger.graphApiVersion;
      }
      if (fb.tokenExpiresAt !== undefined) {
        this.state.facebookMessenger.tokenExpiresAt =
          typeof fb.tokenExpiresAt === 'string' && fb.tokenExpiresAt.trim()
            ? fb.tokenExpiresAt.trim()
            : null;
      }
      if (fb.connectedAccountName !== undefined) {
        this.state.facebookMessenger.connectedAccountName =
          typeof fb.connectedAccountName === 'string' && fb.connectedAccountName.trim()
            ? fb.connectedAccountName.trim()
            : null;
      }
      if (fb.oauthConnectedAt !== undefined) {
        this.state.facebookMessenger.oauthConnectedAt =
          typeof fb.oauthConnectedAt === 'string' && fb.oauthConnectedAt.trim()
            ? fb.oauthConnectedAt.trim()
            : null;
      }
    }

    const zalo = asPlainRecord(src.zaloOa);
    if (zalo) {
      if (typeof zalo.enabled === 'boolean') this.state.zaloOa.enabled = zalo.enabled;
      const oaId = cleanNonMasked(zalo.oaId);
      if (oaId) {
        this.state.zaloOa.oaId = oaId;
        this.config.omnichannelZaloOaId = oaId;
      }
      const appId = cleanNonMasked(zalo.appId);
      if (appId) {
        this.state.zaloOa.appId = appId;
        this.config.omnichannelZaloAppId = appId;
      }
      const appSecret = cleanNonMasked(zalo.appSecret);
      if (appSecret) {
        this.state.zaloOa.appSecret = appSecret;
        this.config.omnichannelZaloAppSecret = appSecret;
      }
      const oaSecret = cleanNonMasked(zalo.oaSecret);
      if (oaSecret) this.state.zaloOa.oaSecret = oaSecret;
      const webhookSecret = cleanNonMasked(zalo.webhookSecret);
      if (webhookSecret) this.state.zaloOa.webhookSecret = webhookSecret;
      const verifyToken = cleanNonMasked(zalo.verifyToken);
      if (verifyToken) this.state.zaloOa.verifyToken = verifyToken;
      const effectiveZaloSigSecret =
        this.state.zaloOa.oaSecret ||
        this.state.zaloOa.webhookSecret ||
        this.state.zaloOa.appSecret;
      if (effectiveZaloSigSecret) {
        this.config.omnichannelZaloOaSecret = effectiveZaloSigSecret;
      }
      const access = cleanNonMasked(zalo.accessToken);
      if (access) {
        this.state.zaloOa.accessToken = access;
        this.config.omnichannelZaloAccessToken = access;
      }
      const refresh = cleanNonMasked(zalo.refreshToken);
      if (refresh) {
        this.state.zaloOa.refreshToken = refresh;
        this.config.omnichannelZaloRefreshToken = refresh;
      }
      if (zalo.tokenExpiresAt !== undefined) {
        this.state.zaloOa.tokenExpiresAt =
          typeof zalo.tokenExpiresAt === 'string' && zalo.tokenExpiresAt.trim()
            ? zalo.tokenExpiresAt.trim()
            : null;
      }
      if (zalo.connectedAccountName !== undefined) {
        this.state.zaloOa.connectedAccountName =
          typeof zalo.connectedAccountName === 'string' && zalo.connectedAccountName.trim()
            ? zalo.connectedAccountName.trim()
            : null;
      }
      if (zalo.oauthConnectedAt !== undefined) {
        this.state.zaloOa.oauthConnectedAt =
          typeof zalo.oauthConnectedAt === 'string' && zalo.oauthConnectedAt.trim()
            ? zalo.oauthConnectedAt.trim()
            : null;
      }
    }

    const shp = asPlainRecord(src.shopeeShop);
    if (shp) {
      if (typeof shp.enabled === 'boolean') this.state.shopeeShop.enabled = shp.enabled;
      const partnerId = cleanNonMasked(shp.partnerId) ?? cleanNonMasked(shp.appId);
      if (partnerId) {
        this.state.shopeeShop.partnerId = partnerId;
        this.state.shopeeShop.appId = partnerId;
        this.config.omnichannelShopeePartnerId = partnerId;
      }
      const partnerKey = cleanNonMasked(shp.partnerKey) ?? cleanNonMasked(shp.appSecret);
      if (partnerKey) {
        this.state.shopeeShop.partnerKey = partnerKey;
        this.state.shopeeShop.appSecret = partnerKey;
      }
      const webhookSecret = cleanNonMasked(shp.webhookSecret);
      if (webhookSecret) this.state.shopeeShop.webhookSecret = webhookSecret;
      const verifyToken = cleanNonMasked(shp.verifyToken);
      if (verifyToken) this.state.shopeeShop.verifyToken = verifyToken;
      const effectiveShpSigKey =
        this.state.shopeeShop.webhookSecret || this.state.shopeeShop.partnerKey;
      if (effectiveShpSigKey) {
        this.config.omnichannelShopeePartnerKey = effectiveShpSigKey;
      }
      const shopId = cleanNonMasked(shp.shopId);
      if (shopId) {
        this.state.shopeeShop.shopId = shopId;
        this.config.omnichannelShopeeShopId = shopId;
      }
      const access = cleanNonMasked(shp.accessToken);
      if (access) {
        this.state.shopeeShop.accessToken = access;
        this.config.omnichannelShopeeAccessToken = access;
      }
      const refresh = cleanNonMasked(shp.refreshToken);
      if (refresh) {
        this.state.shopeeShop.refreshToken = refresh;
        this.config.omnichannelShopeeRefreshToken = refresh;
      }
      if (typeof shp.apiBaseUrl === 'string' && shp.apiBaseUrl.trim()) {
        try {
          const validBase = this.validateConfigurablePlatformBaseUrl(
            shp.apiBaseUrl,
            ['partner.shopeemobile.com', 'partner.test-stable.shopeemobile.com'],
            'shopeeShop.apiBaseUrl',
          );
          this.state.shopeeShop.apiBaseUrl = validBase;
          this.config.omnichannelShopeeApiBaseUrl = validBase;
        } catch {
          // Ignore malformed stored base URL during non-throwing hydration
        }
      }
      if (shp.tokenExpiresAt !== undefined) {
        this.state.shopeeShop.tokenExpiresAt =
          typeof shp.tokenExpiresAt === 'string' && shp.tokenExpiresAt.trim()
            ? shp.tokenExpiresAt.trim()
            : null;
      }
      if (shp.connectedAccountName !== undefined) {
        this.state.shopeeShop.connectedAccountName =
          typeof shp.connectedAccountName === 'string' && shp.connectedAccountName.trim()
            ? shp.connectedAccountName.trim()
            : null;
      }
      if (shp.oauthConnectedAt !== undefined) {
        this.state.shopeeShop.oauthConnectedAt =
          typeof shp.oauthConnectedAt === 'string' && shp.oauthConnectedAt.trim()
            ? shp.oauthConnectedAt.trim()
            : null;
      }
    }

    const tts = asPlainRecord(src.tiktokShop);
    if (tts) {
      if (typeof tts.enabled === 'boolean') this.state.tiktokShop.enabled = tts.enabled;
      const appKey = cleanNonMasked(tts.appKey) ?? cleanNonMasked(tts.appId);
      if (appKey) {
        this.state.tiktokShop.appKey = appKey;
        this.state.tiktokShop.appId = appKey;
        this.config.omnichannelTiktokAppKey = appKey;
      }
      const appSecret = cleanNonMasked(tts.appSecret);
      if (appSecret) this.state.tiktokShop.appSecret = appSecret;
      const webhookSecret = cleanNonMasked(tts.webhookSecret);
      if (webhookSecret) this.state.tiktokShop.webhookSecret = webhookSecret;
      const verifyToken = cleanNonMasked(tts.verifyToken);
      if (verifyToken) this.state.tiktokShop.verifyToken = verifyToken;
      const effectiveTtsSigSecret =
        this.state.tiktokShop.webhookSecret || this.state.tiktokShop.appSecret;
      if (effectiveTtsSigSecret) {
        this.config.omnichannelTiktokAppSecret = effectiveTtsSigSecret;
      }
      const shopId = cleanNonMasked(tts.shopId);
      if (shopId) this.state.tiktokShop.shopId = shopId;
      const shopCipher = cleanNonMasked(tts.shopCipher);
      if (shopCipher) {
        this.state.tiktokShop.shopCipher = shopCipher;
        this.config.omnichannelTiktokShopCipher = shopCipher;
      }
      const access = cleanNonMasked(tts.accessToken);
      if (access) {
        this.state.tiktokShop.accessToken = access;
        this.config.omnichannelTiktokAccessToken = access;
      }
      const refresh = cleanNonMasked(tts.refreshToken);
      if (refresh) this.state.tiktokShop.refreshToken = refresh;
      if (typeof tts.apiBaseUrl === 'string' && tts.apiBaseUrl.trim()) {
        try {
          const validBase = this.validateConfigurablePlatformBaseUrl(
            tts.apiBaseUrl,
            ['open-api.tiktokglobalshop.com'],
            'tiktokShop.apiBaseUrl',
          );
          this.state.tiktokShop.apiBaseUrl = validBase;
          this.config.omnichannelTiktokApiBaseUrl = validBase;
        } catch {
          // Ignore malformed stored base URL during non-throwing hydration
        }
      }
      if (tts.tokenExpiresAt !== undefined) {
        this.state.tiktokShop.tokenExpiresAt =
          typeof tts.tokenExpiresAt === 'string' && tts.tokenExpiresAt.trim()
            ? tts.tokenExpiresAt.trim()
            : null;
      }
      if (tts.connectedAccountName !== undefined) {
        this.state.tiktokShop.connectedAccountName =
          typeof tts.connectedAccountName === 'string' && tts.connectedAccountName.trim()
            ? tts.connectedAccountName.trim()
            : null;
      }
      if (tts.oauthConnectedAt !== undefined) {
        this.state.tiktokShop.oauthConnectedAt =
          typeof tts.oauthConnectedAt === 'string' && tts.oauthConnectedAt.trim()
            ? tts.oauthConnectedAt.trim()
            : null;
      }
    }

    if (options.persistedInVault === true) {
      this.state.persistedInVault = true;
    }
  }

  /**
   * Auto-detects the public HTTPS Webhook base URL from configured `publicWebhookBaseUrl`,
   * reverse-proxy `x-forwarded-proto` + `x-forwarded-host`, or HTTPS Dev Tunnel `Origin` / `Referer`.
   */
  detectPublicWebhookBaseUrl(req?: Request): string {
    const configured = this.state.publicWebhookBaseUrl;
    const isLocalUrl = (raw: string): boolean => {
      try {
        const host = new URL(raw).hostname.toLowerCase();
        return host === 'localhost' || host === '127.0.0.1';
      } catch {
        return true;
      }
    };

    if (configured && !isLocalUrl(configured)) {
      return configured;
    }

    if (req?.headers) {
      const fwdProtoRaw = req.headers['x-forwarded-proto'];
      const fwdHostRaw = req.headers['x-forwarded-host'] ?? req.headers.host;
      const proto = (Array.isArray(fwdProtoRaw) ? fwdProtoRaw[0] : fwdProtoRaw)
        ?.split(',')[0]
        ?.trim()
        .toLowerCase();
      const host = (Array.isArray(fwdHostRaw) ? fwdHostRaw[0] : fwdHostRaw)
        ?.split(',')[0]
        ?.trim();
      if (proto === 'https' && host && !/[\s/@\\]/.test(host)) {
        const candidate = `https://${host}`;
        const check = validatePublicWebhookBaseUrl(candidate, {
          nodeEnv: this.config.nodeEnv,
          appEnv: this.config.appEnv,
        });
        if (check.ok && check.normalizedUrl && !isLocalUrl(check.normalizedUrl)) {
          return check.normalizedUrl;
        }
      }

      for (const rawHdr of [req.headers.origin, req.headers.referer]) {
        const val = Array.isArray(rawHdr) ? rawHdr[0] : rawHdr;
        if (typeof val === 'string' && val.trim().toLowerCase().startsWith('https://')) {
          try {
            const origin = new URL(val.trim()).origin;
            const check = validatePublicWebhookBaseUrl(origin, {
              nodeEnv: this.config.nodeEnv,
              appEnv: this.config.appEnv,
            });
            if (check.ok && check.normalizedUrl && !isLocalUrl(check.normalizedUrl)) {
              return check.normalizedUrl;
            }
          } catch {
            // Ignore malformed header
          }
        }
      }
    }

    return configured || `http://localhost:${this.config.port || 4000}`;
  }

  /** Internal read-only snapshot used strictly by OmnichannelOAuthAndOrderSyncService. */
  getInternalCredentialsSnapshot(): InternalConnectorsState {
    return {
      publicWebhookBaseUrl: this.state.publicWebhookBaseUrl,
      persistedInVault: this.state.persistedInVault,
      facebookMessenger: { ...this.state.facebookMessenger },
      zaloOa: { ...this.state.zaloOa },
      shopeeShop: { ...this.state.shopeeShop },
      tiktokShop: { ...this.state.tiktokShop },
    };
  }

  getPlatformApiBaseUrls(): {
    metaGraphBaseUrl: string;
    zaloOpenApiBaseUrl: string;
    zaloOauthBaseUrl: string;
    shopeeBaseUrl: string;
    tiktokBaseUrl: string;
  } {
    return {
      metaGraphBaseUrl: this.resolveMetaGraphBaseUrl(),
      zaloOpenApiBaseUrl: this.resolveZaloOpenApiBaseUrl(),
      zaloOauthBaseUrl: this.resolveZaloOauthBaseUrl(),
      shopeeBaseUrl: this.resolveShopeeBaseUrl(),
      tiktokBaseUrl: this.resolveTiktokBaseUrl(),
    };
  }

  performAllowedPlatformFetch(params: {
    url: string;
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    secretsToScrub: readonly string[];
  }) {
    return this.performJsonFetch(params);
  }

  async persistOmnichannelPatchToVault(
    patch: Record<string, unknown>,
    options: {
      correlationId?: string;
      actorId?: string | null;
      actorEmail?: string | null;
    } = {},
  ): Promise<boolean> {
    if (!this.proxy) {
      return false;
    }
    try {
      const res = await this.proxy.request({
        method: 'PUT',
        url: `${this.resolveAuthCustomerBaseUrl()}/v1/admin/agency-settings/omnichannel`,
        body: {
          skipLiveVerify: true,
          payload: patch,
        },
        correlationId: options.correlationId ?? 'omni-vault-write-through',
        timeoutMs: 5_000,
        disableRetry: true,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
          ...(options.actorId ? { 'x-actor-id': options.actorId, 'x-user-id': options.actorId } : {}),
          ...(options.actorEmail
            ? { 'x-actor-email': options.actorEmail, 'x-user-email': options.actorEmail }
            : {}),
          'x-actor-roles': 'SUPER_ADMIN',
        },
      });
      if (res?.ok) {
        this.state.persistedInVault = true;
        return true;
      }
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Non-fatal error writing omnichannel connector patch through to auth-customer Vault',
      );
    }
    return false;
  }

  /**
   * Test-only hook allowing local `node:http` `http://127.0.0.1:<port>` base URL overrides.
   * Refuses to activate outside test runtime.
   */
  setTestBaseUrlOverrides(overrides: LivePlatformTestBaseUrlOverrides): void {
    if (!this.isTestRuntime()) {
      throw new Error(
        'setTestBaseUrlOverrides is strictly restricted to NODE_ENV=test / VITEST=true.',
      );
    }
    this.testBaseUrlOverrides = { ...overrides };
  }

  recordLiveInboundTimestamp(
    platform: OmnichannelPlatform,
    isoTimestamp?: string,
  ): void {
    if (platform === OmnichannelPlatform.WEB_STOREFRONT) {
      return;
    }
    this.lastLiveInboundAt.set(
      platform,
      isoTimestamp?.trim() || new Date().toISOString(),
    );
  }

  async markSandboxThread(
    platform: OmnichannelPlatform,
    externalThreadId: string,
  ): Promise<void> {
    const cleanThread = externalThreadId.trim();
    if (!cleanThread) {
      return;
    }
    const key = `${platform}:${cleanThread}`;
    if (!this.knownSandboxThreads.has(key)) {
      if (this.knownSandboxThreads.size >= MAX_RAM_SANDBOX_THREADS) {
        const oldest = this.knownSandboxThreads.values().next().value;
        if (oldest) {
          this.knownSandboxThreads.delete(oldest);
        }
      }
      this.knownSandboxThreads.add(key);
    }
    await this.redis
      .setSafe(`omni:sandbox:thread:${key}`, '1', OMNICHANNEL_RECIPIENT_REDIS_TTL_SECONDS)
      .catch(() => false);
  }

  isKnownSandboxThreadSync(
    platform: string,
    externalThreadId: string,
  ): boolean {
    const cleanThread = externalThreadId.trim();
    if (!cleanThread) {
      return false;
    }
    if (cleanThread.startsWith('sandbox-')) {
      return true;
    }
    return this.knownSandboxThreads.has(`${platform.trim().toUpperCase()}:${cleanThread}`);
  }

  async isKnownSandboxThread(
    platform: OmnichannelPlatform,
    externalThreadId: string,
  ): Promise<boolean> {
    if (this.isKnownSandboxThreadSync(platform, externalThreadId)) {
      return true;
    }
    const cleanThread = externalThreadId.trim();
    if (!cleanThread) {
      return false;
    }
    const key = `${platform}:${cleanThread}`;
    const cached = await this.redis
      .getSafe(`omni:sandbox:thread:${key}`)
      .catch(() => null);
    if (cached === '1') {
      this.knownSandboxThreads.add(key);
      return true;
    }
    return false;
  }

  // ==========================================================================
  // 1. HKDF-SHA256 + AES-256-GCM Encrypted Recipient Routing Map
  // ==========================================================================

  private deriveRecipientAesKey(): Buffer {
    const internalSecret =
      (this.config.internalServiceSecret ?? '').trim() ||
      DEV_DEFAULT_INTERNAL_SERVICE_SECRET;
    const derived = crypto.hkdfSync(
      'sha256',
      Buffer.from(internalSecret, 'utf8'),
      Buffer.from('atelier-omni-recipient-v1', 'utf8'),
      Buffer.from('aes-256-gcm', 'utf8'),
      32,
    );
    return Buffer.from(derived);
  }

  encryptRecipientId(
    plaintextSenderId: string,
    platform: OmnichannelPlatform,
    externalThreadId: string,
  ): string {
    const key = this.deriveRecipientAesKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`${platform}:${externalThreadId}`, 'utf8'));
    const encrypted = Buffer.concat([
      cipher.update(plaintextSenderId, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    return `v1:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
  }

  decryptRecipientId(
    envelope: string,
    platform: OmnichannelPlatform,
    externalThreadId: string,
  ): string | null {
    if (typeof envelope !== 'string' || !envelope.startsWith('v1:')) {
      return null;
    }
    const parts = envelope.split(':');
    if (parts.length !== 4) {
      return null;
    }
    const [, ivHex, tagHex, cipherHex] = parts;
    if (
      !ivHex ||
      !tagHex ||
      !cipherHex ||
      ivHex.length !== 24 ||
      tagHex.length !== 32 ||
      cipherHex.length < 2 ||
      cipherHex.length % 2 !== 0 ||
      !/^[0-9a-f]+$/i.test(ivHex) ||
      !/^[0-9a-f]+$/i.test(tagHex) ||
      !/^[0-9a-f]+$/i.test(cipherHex)
    ) {
      return null;
    }
    try {
      const key = this.deriveRecipientAesKey();
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(ivHex, 'hex'),
      );
      decipher.setAAD(Buffer.from(`${platform}:${externalThreadId}`, 'utf8'));
      decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(cipherHex, 'hex')),
        decipher.final(),
      ])
        .toString('utf8')
        .trim();
      return decrypted || null;
    } catch {
      return null;
    }
  }

  async rememberInboundRecipient(
    platform: OmnichannelPlatform,
    externalThreadId: string,
    externalSenderId: string,
  ): Promise<void> {
    if (platform === OmnichannelPlatform.WEB_STOREFRONT) {
      return;
    }
    const cleanThread = externalThreadId.trim();
    const cleanSender = externalSenderId.trim();
    if (!cleanThread || !cleanSender) {
      return;
    }

    const redisKey = `omni:recipient:v1:${platform}:${cleanThread}`;
    const envelope = this.encryptRecipientId(cleanSender, platform, cleanThread);

    if (
      !this.ramRecipients.has(redisKey) &&
      this.ramRecipients.size >= MAX_RAM_RECIPIENT_ENTRIES
    ) {
      const oldestKey = this.ramRecipients.keys().next().value;
      if (oldestKey) {
        this.ramRecipients.delete(oldestKey);
      }
    }
    this.ramRecipients.set(redisKey, {
      envelope,
      expiresAtMs: Date.now() + OMNICHANNEL_RECIPIENT_REDIS_TTL_SECONDS * 1000,
    });

    await this.redis
      .setSafe(redisKey, envelope, OMNICHANNEL_RECIPIENT_REDIS_TTL_SECONDS)
      .catch(() => false);
  }

  async resolveRecipientId(
    platform: OmnichannelPlatform,
    externalThreadId: string,
    explicitRecipientId?: string | null,
  ): Promise<string | null> {
    if (
      typeof explicitRecipientId === 'string' &&
      explicitRecipientId.trim().length > 0
    ) {
      return explicitRecipientId.trim();
    }

    const cleanThread = externalThreadId.trim();
    if (!cleanThread) {
      return null;
    }

    const redisKey = `omni:recipient:v1:${platform}:${cleanThread}`;
    const fromRedis = await this.redis.getSafe(redisKey).catch(() => null);
    if (fromRedis) {
      const decrypted = this.decryptRecipientId(fromRedis, platform, cleanThread);
      if (decrypted) {
        return decrypted;
      }
    }

    const ramEntry = this.ramRecipients.get(redisKey);
    if (ramEntry) {
      if (ramEntry.expiresAtMs > Date.now()) {
        const decrypted = this.decryptRecipientId(
          ramEntry.envelope,
          platform,
          cleanThread,
        );
        if (decrypted) {
          return decrypted;
        }
      } else {
        this.ramRecipients.delete(redisKey);
      }
    }

    return this.parseRecipientFromThreadIdFallback(platform, cleanThread);
  }

  private parseRecipientFromThreadIdFallback(
    platform: OmnichannelPlatform,
    externalThreadId: string,
  ): string | null {
    const parts = externalThreadId.split(':');
    switch (platform) {
      case OmnichannelPlatform.FACEBOOK_MESSENGER: {
        // Canonical: `fbm:<pageId>:<psid>` or `facebook_messenger:<psid>`
        if (parts[0] === 'fbm' && parts.length >= 3) {
          return parts.slice(2).join(':').trim() || null;
        }
        if (parts[0] === 'facebook_messenger' && parts.length >= 2) {
          return parts.slice(1).join(':').trim() || null;
        }
        return null;
      }
      case OmnichannelPlatform.ZALO_OA: {
        // Canonical: `zlo:<oaId>:<userId>` or `zalo_oa:<userId>`
        if (parts[0] === 'zlo' && parts.length >= 3) {
          return parts.slice(2).join(':').trim() || null;
        }
        if (parts[0] === 'zalo_oa' && parts.length >= 2) {
          return parts.slice(1).join(':').trim() || null;
        }
        return null;
      }
      case OmnichannelPlatform.SHOPEE_SHOP: {
        // Canonical: `shp:<shopId>:<convId>:<buyerId>` or `shp-conv-<buyerId>`
        if (parts[0] === 'shp' && parts.length >= 4) {
          return parts.slice(3).join(':').trim() || null;
        }
        if (externalThreadId.startsWith('shp-conv-')) {
          return externalThreadId.slice('shp-conv-'.length).trim() || null;
        }
        if (parts[0] === 'shopee_shop' && parts.length >= 2) {
          return parts.slice(1).join(':').trim() || null;
        }
        return null;
      }
      case OmnichannelPlatform.TIKTOK_SHOP: {
        // TikTok uses conversationId directly in URL path
        if (parts[0] === 'tts' && parts.length >= 3) {
          return parts.slice(2).join(':').trim() || null;
        }
        return externalThreadId || null;
      }
      default:
        return null;
    }
  }

  private extractMetaPageIdFromThread(externalThreadId: string): string | null {
    const parts = externalThreadId.trim().split(':');
    if (parts[0] === 'fbm' && parts.length >= 3) {
      const candidate = (parts[1] ?? '').trim();
      if (candidate && candidate !== 'fb-page') {
        return candidate;
      }
    }
    return null;
  }

  private resolveTiktokConversationId(externalThreadId: string): string | null {
    const trimmed = externalThreadId.trim();
    if (!trimmed) {
      return null;
    }
    const parts = trimmed.split(':');
    if (parts[0] === 'tts' && parts.length >= 3) {
      return parts.slice(2).join(':').trim() || null;
    }
    return trimmed;
  }

  // ==========================================================================
  // 2. Connector Masked Status & Hot .env Persistence
  // ==========================================================================

  getConnectorsStatus(req?: Request): {
    publicWebhookBaseUrl: string;
    persistedInVault: boolean;
    platforms: OmnichannelPlatformConnectorStatus[];
  } {
    const effectiveBase = this.detectPublicWebhookBaseUrl(req);

    const buildCallbackUrl = (slug: OmnichannelConnectorRouteSlugValue): string =>
      `${effectiveBase}/api/v1/webhooks/omnichannel/${slug}`;

    // 1. Facebook Messenger
    const fb = this.state.facebookMessenger;
    const fbSigSecret = fb.webhookSecret || fb.appSecret;
    const fbMissing: string[] = [];
    if (!fb.pageAccessToken) fbMissing.push('Mã truy cập Trang Facebook');
    if (!fbSigSecret) fbMissing.push('Khóa bí mật ứng dụng Facebook');
    if (!fb.verifyToken) fbMissing.push('Mã xác thực nhận sự kiện Facebook');
    const fbOutboundReady = Boolean(fb.pageAccessToken);
    const fbInboundReady = Boolean(fbSigSecret && fb.verifyToken);

    const fbStatus = OmnichannelPlatformConnectorStatusSchema.parse({
      platform: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
      routeSlug: OmnichannelConnectorRouteSlug.FACEBOOK_MESSENGER,
      mode:
        fbOutboundReady && fbInboundReady
          ? OmnichannelConnectorMode.LIVE_API
          : OmnichannelConnectorMode.UNCONFIGURED,
      enabled: fb.enabled,
      inboundReady: fbInboundReady,
      outboundReady: fbOutboundReady,
      webhookCallbackUrl: buildCallbackUrl(
        OmnichannelConnectorRouteSlug.FACEBOOK_MESSENGER,
      ),
      verifyTokenConfigured: Boolean(fb.verifyToken),
      verifyTokenHint: maskOmnichannelSecretHint(fb.verifyToken),
      missingEnvKeys: fbMissing,
      configuredFields: {
        appId: Boolean(fb.appId),
        pageId: Boolean(fb.pageId),
        pageAccessToken: Boolean(fb.pageAccessToken),
        accessToken: Boolean(fb.accessToken || fb.pageAccessToken),
        refreshToken: Boolean(fb.refreshToken),
        appSecret: Boolean(fb.appSecret),
        webhookSecret: Boolean(fb.webhookSecret || fb.appSecret),
        verifyToken: Boolean(fb.verifyToken),
        graphApiVersion: Boolean(fb.graphApiVersion),
      },
      maskedHints: {
        appId: maskOmnichannelSecretHint(fb.appId),
        pageId: maskOmnichannelSecretHint(fb.pageId),
        pageAccessToken: maskOmnichannelSecretHint(fb.pageAccessToken),
        accessToken: maskOmnichannelSecretHint(fb.accessToken || fb.pageAccessToken),
        refreshToken: maskOmnichannelSecretHint(fb.refreshToken),
        appSecret: maskOmnichannelSecretHint(fb.appSecret),
        webhookSecret: maskOmnichannelSecretHint(fb.webhookSecret || fb.appSecret),
        verifyToken: maskOmnichannelSecretHint(fb.verifyToken),
      },
      apiBaseUrl: `${this.resolveMetaGraphBaseUrl()}/${fb.graphApiVersion}`,
      connectedAccountId: fb.pageId || null,
      connectedAccountName: fb.connectedAccountName,
      oauthConnectedAt: fb.oauthConnectedAt,
      tokenExpiresAt: fb.tokenExpiresAt,
      oauthSupported: true,
      persistedInVault: this.state.persistedInVault,
      lastLiveInboundAt:
        this.lastLiveInboundAt.get(
          ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
        ) ?? null,
      lastLiveOutboundAt:
        this.lastLiveOutboundAt.get(
          ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
        ) ?? null,
      lastProbeResult:
        this.lastProbeResults.get(
          ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
        ) ?? null,
    });

    // 2. Zalo OA
    const zalo = this.state.zaloOa;
    const zaloSigSecret = zalo.oaSecret || zalo.webhookSecret || zalo.appSecret;
    const zaloCanAutoRefresh = Boolean(
      zalo.refreshToken && zalo.appId && zalo.appSecret,
    );
    const zaloMissing: string[] = [];
    if (!zalo.accessToken && !zaloCanAutoRefresh) {
      zaloMissing.push('Mã truy cập Zalo Official Account');
    }
    if (!zaloSigSecret) {
      zaloMissing.push('Khóa bí mật nhận sự kiện Zalo OA');
    }
    const zaloOutboundReady = Boolean(zalo.accessToken || zaloCanAutoRefresh);
    const zaloInboundReady = Boolean(zaloSigSecret);

    const zaloStatus = OmnichannelPlatformConnectorStatusSchema.parse({
      platform: ExternalMarketplacePlatform.ZALO_OA,
      routeSlug: OmnichannelConnectorRouteSlug.ZALO_OA,
      mode:
        zaloOutboundReady && zaloInboundReady
          ? OmnichannelConnectorMode.LIVE_API
          : OmnichannelConnectorMode.UNCONFIGURED,
      enabled: zalo.enabled,
      inboundReady: zaloInboundReady,
      outboundReady: zaloOutboundReady,
      webhookCallbackUrl: buildCallbackUrl(OmnichannelConnectorRouteSlug.ZALO_OA),
      verifyTokenConfigured: Boolean(zaloSigSecret),
      verifyTokenHint: maskOmnichannelSecretHint(zaloSigSecret),
      missingEnvKeys: zaloMissing,
      configuredFields: {
        oaId: Boolean(zalo.oaId),
        appId: Boolean(zalo.appId),
        appSecret: Boolean(zalo.appSecret),
        oaSecret: Boolean(zalo.oaSecret),
        webhookSecret: Boolean(zaloSigSecret),
        verifyToken: Boolean(zalo.verifyToken || zaloSigSecret),
        accessToken: Boolean(zalo.accessToken),
        refreshToken: Boolean(zalo.refreshToken),
      },
      maskedHints: {
        oaId: maskOmnichannelSecretHint(zalo.oaId),
        appId: maskOmnichannelSecretHint(zalo.appId),
        appSecret: maskOmnichannelSecretHint(zalo.appSecret),
        oaSecret: maskOmnichannelSecretHint(zalo.oaSecret),
        webhookSecret: maskOmnichannelSecretHint(zaloSigSecret),
        verifyToken: maskOmnichannelSecretHint(zalo.verifyToken || zaloSigSecret),
        accessToken: maskOmnichannelSecretHint(zalo.accessToken),
        refreshToken: maskOmnichannelSecretHint(zalo.refreshToken),
      },
      apiBaseUrl: this.resolveZaloOpenApiBaseUrl(),
      connectedAccountId: zalo.oaId || null,
      connectedAccountName: zalo.connectedAccountName,
      oauthConnectedAt: zalo.oauthConnectedAt,
      tokenExpiresAt: zalo.tokenExpiresAt,
      oauthSupported: true,
      persistedInVault: this.state.persistedInVault,
      lastLiveInboundAt:
        this.lastLiveInboundAt.get(ExternalMarketplacePlatform.ZALO_OA) ?? null,
      lastLiveOutboundAt:
        this.lastLiveOutboundAt.get(ExternalMarketplacePlatform.ZALO_OA) ?? null,
      lastProbeResult:
        this.lastProbeResults.get(ExternalMarketplacePlatform.ZALO_OA) ?? null,
    });

    // 3. Shopee Open Platform v2
    const shp = this.state.shopeeShop;
    const shpSigKey = shp.webhookSecret || shp.partnerKey;
    const shpCanRefresh = Boolean(
      shp.refreshToken && shp.partnerId && shp.partnerKey && shp.shopId,
    );
    const shpMissing: string[] = [];
    if (!shp.partnerId) shpMissing.push('Mã đối tác Shopee');
    if (!shp.partnerKey) shpMissing.push('Khóa bí mật đối tác Shopee');
    if (!shp.shopId) shpMissing.push('Mã gian hàng Shopee');
    if (!shp.accessToken && !shpCanRefresh) shpMissing.push('Mã truy cập Shopee');
    const shpOutboundReady = Boolean(
      shp.partnerId && shp.partnerKey && shp.shopId && (shp.accessToken || shpCanRefresh),
    );
    const shpInboundReady = Boolean(shpSigKey);

    const shpStatus = OmnichannelPlatformConnectorStatusSchema.parse({
      platform: ExternalMarketplacePlatform.SHOPEE_SHOP,
      routeSlug: OmnichannelConnectorRouteSlug.SHOPEE_SHOP,
      mode:
        shpOutboundReady && shpInboundReady
          ? OmnichannelConnectorMode.LIVE_API
          : OmnichannelConnectorMode.UNCONFIGURED,
      enabled: shp.enabled,
      inboundReady: shpInboundReady,
      outboundReady: shpOutboundReady,
      webhookCallbackUrl: buildCallbackUrl(
        OmnichannelConnectorRouteSlug.SHOPEE_SHOP,
      ),
      verifyTokenConfigured: Boolean(shpSigKey),
      verifyTokenHint: maskOmnichannelSecretHint(shpSigKey),
      missingEnvKeys: shpMissing,
      configuredFields: {
        partnerId: Boolean(shp.partnerId),
        appId: Boolean(shp.partnerId),
        partnerKey: Boolean(shp.partnerKey),
        appSecret: Boolean(shp.partnerKey),
        shopId: Boolean(shp.shopId),
        webhookSecret: Boolean(shpSigKey),
        accessToken: Boolean(shp.accessToken),
        refreshToken: Boolean(shp.refreshToken),
        apiBaseUrl: Boolean(shp.apiBaseUrl),
      },
      maskedHints: {
        partnerId: maskOmnichannelSecretHint(shp.partnerId),
        appId: maskOmnichannelSecretHint(shp.partnerId),
        partnerKey: maskOmnichannelSecretHint(shp.partnerKey),
        appSecret: maskOmnichannelSecretHint(shp.partnerKey),
        shopId: maskOmnichannelSecretHint(shp.shopId),
        webhookSecret: maskOmnichannelSecretHint(shpSigKey),
        accessToken: maskOmnichannelSecretHint(shp.accessToken),
        refreshToken: maskOmnichannelSecretHint(shp.refreshToken),
      },
      apiBaseUrl: this.resolveShopeeBaseUrl(),
      connectedAccountId: shp.shopId || null,
      connectedAccountName: shp.connectedAccountName,
      oauthConnectedAt: shp.oauthConnectedAt,
      tokenExpiresAt: shp.tokenExpiresAt,
      oauthSupported: true,
      persistedInVault: this.state.persistedInVault,
      lastLiveInboundAt:
        this.lastLiveInboundAt.get(ExternalMarketplacePlatform.SHOPEE_SHOP) ??
        null,
      lastLiveOutboundAt:
        this.lastLiveOutboundAt.get(ExternalMarketplacePlatform.SHOPEE_SHOP) ??
        null,
      lastProbeResult:
        this.lastProbeResults.get(ExternalMarketplacePlatform.SHOPEE_SHOP) ?? null,
    });

    // 4. TikTok Shop Partner 202309
    const tts = this.state.tiktokShop;
    const ttsSigSecret = tts.webhookSecret || tts.appSecret;
    const ttsCanRefresh = Boolean(tts.refreshToken && tts.appKey && tts.appSecret);
    const ttsMissing: string[] = [];
    if (!tts.appKey) ttsMissing.push('Mã ứng dụng TikTok Shop');
    if (!tts.appSecret) ttsMissing.push('Khóa bí mật TikTok Shop');
    if (!tts.shopCipher) ttsMissing.push('Mã định danh gian hàng TikTok Shop');
    if (!tts.accessToken && !ttsCanRefresh) ttsMissing.push('Mã truy cập TikTok Shop');
    const ttsOutboundReady = Boolean(
      tts.appKey && tts.appSecret && tts.shopCipher && (tts.accessToken || ttsCanRefresh),
    );
    const ttsInboundReady = Boolean(tts.appKey && ttsSigSecret);

    const ttsStatus = OmnichannelPlatformConnectorStatusSchema.parse({
      platform: ExternalMarketplacePlatform.TIKTOK_SHOP,
      routeSlug: OmnichannelConnectorRouteSlug.TIKTOK_SHOP,
      mode:
        ttsOutboundReady && ttsInboundReady
          ? OmnichannelConnectorMode.LIVE_API
          : OmnichannelConnectorMode.UNCONFIGURED,
      enabled: tts.enabled,
      inboundReady: ttsInboundReady,
      outboundReady: ttsOutboundReady,
      webhookCallbackUrl: buildCallbackUrl(
        OmnichannelConnectorRouteSlug.TIKTOK_SHOP,
      ),
      verifyTokenConfigured: Boolean(tts.appKey && ttsSigSecret),
      verifyTokenHint: maskOmnichannelSecretHint(ttsSigSecret),
      missingEnvKeys: ttsMissing,
      configuredFields: {
        appKey: Boolean(tts.appKey),
        appId: Boolean(tts.appKey),
        appSecret: Boolean(tts.appSecret),
        shopId: Boolean(tts.shopId || tts.shopCipher),
        shopCipher: Boolean(tts.shopCipher),
        webhookSecret: Boolean(ttsSigSecret),
        accessToken: Boolean(tts.accessToken),
        refreshToken: Boolean(tts.refreshToken),
        apiBaseUrl: Boolean(tts.apiBaseUrl),
      },
      maskedHints: {
        appKey: maskOmnichannelSecretHint(tts.appKey),
        appId: maskOmnichannelSecretHint(tts.appKey),
        appSecret: maskOmnichannelSecretHint(tts.appSecret),
        shopId: maskOmnichannelSecretHint(tts.shopId || tts.shopCipher),
        shopCipher: maskOmnichannelSecretHint(tts.shopCipher),
        webhookSecret: maskOmnichannelSecretHint(ttsSigSecret),
        accessToken: maskOmnichannelSecretHint(tts.accessToken),
        refreshToken: maskOmnichannelSecretHint(tts.refreshToken),
      },
      apiBaseUrl: this.resolveTiktokBaseUrl(),
      connectedAccountId: tts.shopId || tts.shopCipher || null,
      connectedAccountName: tts.connectedAccountName,
      oauthConnectedAt: tts.oauthConnectedAt,
      tokenExpiresAt: tts.tokenExpiresAt,
      oauthSupported: true,
      persistedInVault: this.state.persistedInVault,
      lastLiveInboundAt:
        this.lastLiveInboundAt.get(ExternalMarketplacePlatform.TIKTOK_SHOP) ??
        null,
      lastLiveOutboundAt:
        this.lastLiveOutboundAt.get(ExternalMarketplacePlatform.TIKTOK_SHOP) ??
        null,
      lastProbeResult:
        this.lastProbeResults.get(ExternalMarketplacePlatform.TIKTOK_SHOP) ?? null,
    });

    return {
      publicWebhookBaseUrl: effectiveBase,
      persistedInVault: this.state.persistedInVault,
      platforms: [fbStatus, zaloStatus, shpStatus, ttsStatus],
    };
  }

  async updateConnectorsConfig(
    input: UpdateOmnichannelConnectorsRequest,
    options: {
      correlationId?: string;
      req?: Request;
      actorId?: string | null;
      actorEmail?: string | null;
      skipVaultWriteThrough?: boolean;
    } = {},
  ): Promise<{
    publicWebhookBaseUrl: string;
    platforms: OmnichannelPlatformConnectorStatus[];
    persistedToEnv: boolean;
    persistedInVault: boolean;
    updatedPlatforms: ExternalMarketplacePlatformValue[];
  }> {
    const correlationId = options.correlationId;
    const envUpdates: Record<string, string> = {};
    const updatedPlatforms = new Set<ExternalMarketplacePlatformValue>();

    // 1. Validate all URL inputs BEFORE mutating any state
    let validatedPublicWebhookUrl: string | undefined;
    if (input.publicWebhookBaseUrl !== undefined) {
      const check = validatePublicWebhookBaseUrl(input.publicWebhookBaseUrl, {
        nodeEnv: this.config.nodeEnv,
        appEnv: this.config.appEnv,
      });
      if (!check.ok) {
        throw new HttpException(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            check.reason,
            { field: 'publicWebhookBaseUrl' },
            { correlationId, service: this.config.serviceName },
          ),
          HttpStatus.BAD_REQUEST,
        );
      }
      validatedPublicWebhookUrl = check.normalizedUrl;
    }

    let validatedShopeeBaseUrl: string | undefined;
    if (
      input.shopeeShop?.apiBaseUrl !== undefined &&
      input.shopeeShop.apiBaseUrl.trim().length > 0
    ) {
      validatedShopeeBaseUrl = this.validateConfigurablePlatformBaseUrl(
        input.shopeeShop.apiBaseUrl,
        ['partner.shopeemobile.com', 'partner.test-stable.shopeemobile.com'],
        'shopeeShop.apiBaseUrl',
        correlationId,
      );
    }

    let validatedTiktokBaseUrl: string | undefined;
    if (
      input.tiktokShop?.apiBaseUrl !== undefined &&
      input.tiktokShop.apiBaseUrl.trim().length > 0
    ) {
      validatedTiktokBaseUrl = this.validateConfigurablePlatformBaseUrl(
        input.tiktokShop.apiBaseUrl,
        ['open-api.tiktokglobalshop.com'],
        'tiktokShop.apiBaseUrl',
        correlationId,
      );
    }

    if (
      input.facebookMessenger?.graphApiVersion !== undefined &&
      input.facebookMessenger.graphApiVersion.trim().length > 0 &&
      !/^v\d+\.\d+$/.test(input.facebookMessenger.graphApiVersion.trim())
    ) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Phiên bản Graph API của Facebook Messenger phải có định dạng v<major>.<minor> (ví dụ: v21.0).',
          { field: 'facebookMessenger.graphApiVersion' },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    // 2. Apply non-empty updates to in-memory state + BffConfig (0ms hot-reload)
    this.applyRuntimeVaultConfig({
      ...(validatedPublicWebhookUrl !== undefined
        ? { publicWebhookBaseUrl: validatedPublicWebhookUrl }
        : {}),
      ...(input.facebookMessenger ? { facebookMessenger: input.facebookMessenger } : {}),
      ...(input.zaloOa ? { zaloOa: input.zaloOa } : {}),
      ...(input.shopeeShop
        ? {
            shopeeShop: {
              ...input.shopeeShop,
              ...(validatedShopeeBaseUrl !== undefined
                ? { apiBaseUrl: validatedShopeeBaseUrl }
                : {}),
            },
          }
        : {}),
      ...(input.tiktokShop
        ? {
            tiktokShop: {
              ...input.tiktokShop,
              ...(validatedTiktokBaseUrl !== undefined
                ? { apiBaseUrl: validatedTiktokBaseUrl }
                : {}),
            },
          }
        : {}),
    });

    if (validatedPublicWebhookUrl !== undefined) {
      envUpdates.OMNICHANNEL_PUBLIC_WEBHOOK_BASE_URL = validatedPublicWebhookUrl;
    }

    const isNonMasked = (v: string | undefined): v is string =>
      Boolean(v && v.trim() && !v.trim().startsWith('••••'));

    if (input.facebookMessenger) {
      const fbIn = input.facebookMessenger;
      updatedPlatforms.add(ExternalMarketplacePlatform.FACEBOOK_MESSENGER);
      if (isNonMasked(fbIn.pageId)) envUpdates.OMNICHANNEL_META_PAGE_ID = this.state.facebookMessenger.pageId;
      if (isNonMasked(fbIn.pageAccessToken) || isNonMasked(fbIn.accessToken)) {
        envUpdates.OMNICHANNEL_META_PAGE_ACCESS_TOKEN = this.state.facebookMessenger.pageAccessToken;
      }
      if (isNonMasked(fbIn.appSecret) || isNonMasked(fbIn.webhookSecret)) {
        envUpdates.OMNICHANNEL_META_APP_SECRET =
          this.state.facebookMessenger.webhookSecret || this.state.facebookMessenger.appSecret;
      }
      if (isNonMasked(fbIn.verifyToken)) {
        envUpdates.OMNICHANNEL_META_VERIFY_TOKEN = this.state.facebookMessenger.verifyToken;
      }
      if (isNonMasked(fbIn.graphApiVersion)) {
        envUpdates.OMNICHANNEL_META_GRAPH_API_VERSION = this.state.facebookMessenger.graphApiVersion;
      }
    }

    if (input.zaloOa) {
      const zIn = input.zaloOa;
      updatedPlatforms.add(ExternalMarketplacePlatform.ZALO_OA);
      if (isNonMasked(zIn.oaId)) envUpdates.OMNICHANNEL_ZALO_OA_ID = this.state.zaloOa.oaId;
      if (isNonMasked(zIn.appId)) envUpdates.OMNICHANNEL_ZALO_APP_ID = this.state.zaloOa.appId;
      if (isNonMasked(zIn.appSecret)) envUpdates.OMNICHANNEL_ZALO_APP_SECRET = this.state.zaloOa.appSecret;
      if (isNonMasked(zIn.oaSecret) || isNonMasked(zIn.webhookSecret)) {
        envUpdates.OMNICHANNEL_ZALO_OA_SECRET =
          this.state.zaloOa.oaSecret || this.state.zaloOa.webhookSecret || this.state.zaloOa.appSecret;
      }
      if (isNonMasked(zIn.accessToken)) envUpdates.OMNICHANNEL_ZALO_ACCESS_TOKEN = this.state.zaloOa.accessToken;
      if (isNonMasked(zIn.refreshToken)) envUpdates.OMNICHANNEL_ZALO_REFRESH_TOKEN = this.state.zaloOa.refreshToken;
    }

    if (input.shopeeShop) {
      const sIn = input.shopeeShop;
      updatedPlatforms.add(ExternalMarketplacePlatform.SHOPEE_SHOP);
      if (isNonMasked(sIn.partnerId) || isNonMasked(sIn.appId)) {
        envUpdates.OMNICHANNEL_SHOPEE_PARTNER_ID = this.state.shopeeShop.partnerId;
      }
      if (isNonMasked(sIn.partnerKey) || isNonMasked(sIn.appSecret) || isNonMasked(sIn.webhookSecret)) {
        envUpdates.OMNICHANNEL_SHOPEE_PARTNER_KEY =
          this.state.shopeeShop.webhookSecret || this.state.shopeeShop.partnerKey;
      }
      if (isNonMasked(sIn.shopId)) envUpdates.OMNICHANNEL_SHOPEE_SHOP_ID = this.state.shopeeShop.shopId;
      if (isNonMasked(sIn.accessToken)) envUpdates.OMNICHANNEL_SHOPEE_ACCESS_TOKEN = this.state.shopeeShop.accessToken;
      if (isNonMasked(sIn.refreshToken)) envUpdates.OMNICHANNEL_SHOPEE_REFRESH_TOKEN = this.state.shopeeShop.refreshToken;
      if (validatedShopeeBaseUrl !== undefined) {
        envUpdates.OMNICHANNEL_SHOPEE_API_BASE_URL = validatedShopeeBaseUrl;
      }
    }

    if (input.tiktokShop) {
      const tIn = input.tiktokShop;
      updatedPlatforms.add(ExternalMarketplacePlatform.TIKTOK_SHOP);
      if (isNonMasked(tIn.appKey) || isNonMasked(tIn.appId)) {
        envUpdates.OMNICHANNEL_TIKTOK_APP_KEY = this.state.tiktokShop.appKey;
      }
      if (isNonMasked(tIn.appSecret) || isNonMasked(tIn.webhookSecret)) {
        envUpdates.OMNICHANNEL_TIKTOK_APP_SECRET =
          this.state.tiktokShop.webhookSecret || this.state.tiktokShop.appSecret;
      }
      if (isNonMasked(tIn.shopCipher)) envUpdates.OMNICHANNEL_TIKTOK_SHOP_CIPHER = this.state.tiktokShop.shopCipher;
      if (isNonMasked(tIn.accessToken)) envUpdates.OMNICHANNEL_TIKTOK_ACCESS_TOKEN = this.state.tiktokShop.accessToken;
      if (validatedTiktokBaseUrl !== undefined) {
        envUpdates.OMNICHANNEL_TIKTOK_API_BASE_URL = validatedTiktokBaseUrl;
      }
    }

    if (!this.isTestRuntime() && input.persistToEnv === true) {
      for (const [key, val] of Object.entries(envUpdates)) {
        process.env[key] = val;
      }
    }

    // 3. Zero-.env AES-256-GCM DB Vault Write-Through (`persistToVault !== false`)
    let persistedInVault = this.state.persistedInVault;
    if (!options.skipVaultWriteThrough && input.persistToVault !== false) {
      const vaultPatch: Record<string, unknown> = {
        ...(validatedPublicWebhookUrl !== undefined
          ? { publicWebhookBaseUrl: validatedPublicWebhookUrl }
          : {}),
        ...(input.facebookMessenger ? { facebookMessenger: input.facebookMessenger } : {}),
        ...(input.zaloOa ? { zaloOa: input.zaloOa } : {}),
        ...(input.shopeeShop ? { shopeeShop: input.shopeeShop } : {}),
        ...(input.tiktokShop ? { tiktokShop: input.tiktokShop } : {}),
      };
      if (Object.keys(vaultPatch).length > 0) {
        const wrote = await this.persistOmnichannelPatchToVault(vaultPatch, {
          correlationId,
          actorId: options.actorId,
          actorEmail: options.actorEmail,
        });
        if (wrote) {
          persistedInVault = true;
        }
      }
    }

    // 4. Optional legacy .env persistence ONLY when explicitly requested (`persistToEnv === true`)
    let persistedToEnv = false;
    if (input.persistToEnv === true) {
      const targetEnvPath = this.resolveTargetEnvFilePath();
      await upsertOmnichannelEnvFile(targetEnvPath, envUpdates);
      persistedToEnv = true;
    }

    const status = this.getConnectorsStatus(options.req);
    return {
      ...status,
      persistedToEnv,
      persistedInVault,
      updatedPlatforms: Array.from(updatedPlatforms),
    };
  }

  // ==========================================================================
  // 2B. Single-Flight 4-Platform Background Token Auto-Refresh (< 5 min expiry)
  // ==========================================================================

  private isTokenExpiringSoon(tokenExpiresAt: string | null): boolean {
    if (!tokenExpiresAt) return false;
    const expMs = Date.parse(tokenExpiresAt);
    if (!Number.isFinite(expMs)) return false;
    return expMs - Date.now() <= 5 * 60_000;
  }

  async refreshExpiringTokensInBackground(): Promise<void> {
    await Promise.allSettled([
      this.ensureFreshPlatformToken(ExternalMarketplacePlatform.FACEBOOK_MESSENGER),
      this.ensureFreshPlatformToken(ExternalMarketplacePlatform.ZALO_OA),
      this.ensureFreshPlatformToken(ExternalMarketplacePlatform.SHOPEE_SHOP),
      this.ensureFreshPlatformToken(ExternalMarketplacePlatform.TIKTOK_SHOP),
    ]);
  }

  async ensureFreshPlatformToken(
    platform: ExternalMarketplacePlatformValue,
  ): Promise<boolean> {
    const existing = this.refreshInFlightByPlatform.get(platform);
    if (existing) {
      return existing;
    }

    let needsRefresh = false;
    switch (platform) {
      case ExternalMarketplacePlatform.FACEBOOK_MESSENGER: {
        const fb = this.state.facebookMessenger;
        needsRefresh = Boolean(
          fb.appId &&
            fb.appSecret &&
            (fb.refreshToken || fb.accessToken || fb.pageAccessToken) &&
            this.isTokenExpiringSoon(fb.tokenExpiresAt),
        );
        break;
      }
      case ExternalMarketplacePlatform.ZALO_OA: {
        const z = this.state.zaloOa;
        needsRefresh = Boolean(
          this.canAutoRefreshZalo() &&
            (!z.accessToken || this.isTokenExpiringSoon(z.tokenExpiresAt)),
        );
        break;
      }
      case ExternalMarketplacePlatform.SHOPEE_SHOP: {
        const shp = this.state.shopeeShop;
        needsRefresh = Boolean(
          shp.partnerId &&
            shp.partnerKey &&
            shp.shopId &&
            shp.refreshToken &&
            (!shp.accessToken || this.isTokenExpiringSoon(shp.tokenExpiresAt)),
        );
        break;
      }
      case ExternalMarketplacePlatform.TIKTOK_SHOP: {
        const tts = this.state.tiktokShop;
        needsRefresh = Boolean(
          tts.appKey &&
            tts.appSecret &&
            tts.refreshToken &&
            (!tts.accessToken || this.isTokenExpiringSoon(tts.tokenExpiresAt)),
        );
        break;
      }
    }

    if (!needsRefresh) {
      return false;
    }

    const job = this.executePlatformTokenRefresh(platform).finally(() => {
      this.refreshInFlightByPlatform.delete(platform);
    });
    this.refreshInFlightByPlatform.set(platform, job);
    return job;
  }

  private async executePlatformTokenRefresh(
    platform: ExternalMarketplacePlatformValue,
  ): Promise<boolean> {
    if (platform === ExternalMarketplacePlatform.ZALO_OA) {
      const next = await this.refreshZaloAccessTokenSingleFlight();
      return Boolean(next);
    }

    if (platform === ExternalMarketplacePlatform.SHOPEE_SHOP) {
      const shp = this.state.shopeeShop;
      const apiPath = '/api/v2/auth/access_token/get';
      const ts = Math.floor(Date.now() / 1000);
      const sign = crypto
        .createHmac('sha256', Buffer.from(shp.partnerKey, 'utf8'))
        .update(`${shp.partnerId}${apiPath}${ts}`, 'utf8')
        .digest('hex');
      const url = `${this.resolveShopeeBaseUrl()}${apiPath}?partner_id=${encodeURIComponent(shp.partnerId)}&timestamp=${ts}&sign=${sign}`;
      const bodyObj = {
        refresh_token: shp.refreshToken,
        partner_id: /^\d+$/.test(shp.partnerId) ? Number(shp.partnerId) : shp.partnerId,
        shop_id: /^\d+$/.test(shp.shopId) ? Number(shp.shopId) : shp.shopId,
      };
      const res = await this.performJsonFetch({
        url,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(bodyObj),
        secretsToScrub: [shp.partnerKey, shp.refreshToken, shp.accessToken],
      });
      if (!res.networkOk || res.statusCode < 200 || res.statusCode >= 300) return false;
      const nextAccess = typeof res.json?.access_token === 'string' ? res.json.access_token.trim() : '';
      const nextRefresh = typeof res.json?.refresh_token === 'string' ? res.json.refresh_token.trim() : '';
      if (!nextAccess) return false;
      const expireInSec = Math.max(300, Number(res.json?.expire_in ?? 14_400));
      const tokenExpiresAt = new Date(Date.now() + expireInSec * 1000).toISOString();
      this.applyRuntimeVaultConfig({
        shopeeShop: {
          accessToken: nextAccess,
          ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
          tokenExpiresAt,
        },
      });
      await this.persistOmnichannelPatchToVault({
        shopeeShop: {
          accessToken: nextAccess,
          ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
          tokenExpiresAt,
        },
      });
      return true;
    }

    if (platform === ExternalMarketplacePlatform.TIKTOK_SHOP) {
      const tts = this.state.tiktokShop;
      const qs = new URLSearchParams({
        app_key: tts.appKey,
        app_secret: tts.appSecret,
        refresh_token: tts.refreshToken,
        grant_type: 'refresh_token',
      }).toString();
      const url = `${this.resolveTiktokBaseUrl()}/api/v2/token/refresh?${qs}`;
      const res = await this.performJsonFetch({
        url,
        method: 'GET',
        headers: { Accept: 'application/json' },
        secretsToScrub: [tts.appSecret, tts.refreshToken, tts.accessToken],
      });
      if (!res.networkOk || res.statusCode < 200 || res.statusCode >= 300) return false;
      const dataObj = asPlainRecord(res.json?.data) ?? res.json;
      const nextAccess =
        typeof dataObj?.access_token === 'string' ? dataObj.access_token.trim() : '';
      const nextRefresh =
        typeof dataObj?.refresh_token === 'string' ? dataObj.refresh_token.trim() : '';
      if (!nextAccess) return false;
      const rawExp = Number(dataObj?.access_token_expire_in ?? 0);
      const expMs =
        rawExp > 1_000_000_000
          ? rawExp * 1000
          : Date.now() + Math.max(3600, rawExp || 86_400) * 1000;
      const tokenExpiresAt = new Date(expMs).toISOString();
      this.applyRuntimeVaultConfig({
        tiktokShop: {
          accessToken: nextAccess,
          ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
          tokenExpiresAt,
        },
      });
      await this.persistOmnichannelPatchToVault({
        tiktokShop: {
          accessToken: nextAccess,
          ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
          tokenExpiresAt,
        },
      });
      return true;
    }

    // FACEBOOK_MESSENGER long-lived token exchange
    const fb = this.state.facebookMessenger;
    const sourceToken = fb.refreshToken || fb.accessToken || fb.pageAccessToken;
    if (!fb.appId || !fb.appSecret || !sourceToken) return false;
    const version = sanitizeMetaGraphVersion(fb.graphApiVersion);
    const qs = new URLSearchParams({
      grant_type: 'fb_exchange_token',
      client_id: fb.appId,
      client_secret: fb.appSecret,
      fb_exchange_token: sourceToken,
    }).toString();
    const url = `${this.resolveMetaGraphBaseUrl()}/${version}/oauth/access_token?${qs}`;
    const res = await this.performJsonFetch({
      url,
      method: 'GET',
      headers: { Accept: 'application/json' },
      secretsToScrub: [fb.appSecret, sourceToken],
    });
    if (!res.networkOk || res.statusCode < 200 || res.statusCode >= 300) return false;
    const nextToken =
      typeof res.json?.access_token === 'string' ? res.json.access_token.trim() : '';
    if (!nextToken) return false;
    const expiresIn = Math.max(3600, Number(res.json?.expires_in ?? 5_184_000));
    const tokenExpiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    this.applyRuntimeVaultConfig({
      facebookMessenger: {
        accessToken: nextToken,
        ...(!fb.pageId ? { pageAccessToken: nextToken } : {}),
        tokenExpiresAt,
      },
    });
    await this.persistOmnichannelPatchToVault({
      facebookMessenger: {
        accessToken: nextToken,
        ...(!fb.pageId ? { pageAccessToken: nextToken } : {}),
        tokenExpiresAt,
      },
    });
    return true;
  }

  // ==========================================================================
  // 3. Live Outbound HTTPS Message Delivery (4 Platforms)
  // ==========================================================================

  async sendLivePlatformMessage(
    req: OutboundTransportRequest,
  ): Promise<OutboundTransportResult> {
    switch (req.platform) {
      case OmnichannelPlatform.FACEBOOK_MESSENGER:
        return this.sendFacebookMessenger(req);
      case OmnichannelPlatform.ZALO_OA:
        return this.sendZaloOa(req);
      case OmnichannelPlatform.SHOPEE_SHOP:
        return this.sendShopeeShop(req);
      case OmnichannelPlatform.TIKTOK_SHOP:
        return this.sendTiktokShop(req);
      default:
        return {
          ok: false,
          statusCode: 400,
          retryable: false,
          errorMessage: `UNSUPPORTED_LIVE_PLATFORM: ${req.platform}`,
        };
    }
  }

  private async sendFacebookMessenger(
    req: OutboundTransportRequest,
  ): Promise<OutboundTransportResult> {
    await this.ensureFreshPlatformToken(
      ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
    );
    const fb = this.state.facebookMessenger;
    if (!fb.pageAccessToken) {
      return {
        ok: false,
        statusCode: 503,
        retryable: false,
        errorMessage:
          'MISSING_LIVE_API_CREDENTIALS: Chưa kết nối Mã truy cập Trang Facebook trong Trung tâm Cài đặt Đại lý.',
      };
    }

    const psid = await this.resolveRecipientId(
      OmnichannelPlatform.FACEBOOK_MESSENGER,
      req.externalThreadId,
      req.externalRecipientId,
    );
    if (!psid) {
      return {
        ok: false,
        statusCode: 400,
        retryable: false,
        errorMessage:
          'UNRESOLVABLE_RECIPIENT_ID: Unable to resolve Facebook Messenger PSID for thread.',
      };
    }

    const targetPageId =
      fb.pageId || this.extractMetaPageIdFromThread(req.externalThreadId) || 'me';
    const version = sanitizeMetaGraphVersion(fb.graphApiVersion);
    const url = `${this.resolveMetaGraphBaseUrl()}/${version}/${encodeURIComponent(targetPageId)}/messages`;

    const httpRes = await this.performJsonFetch({
      url,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fb.pageAccessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        recipient: { id: psid },
        messaging_type: 'RESPONSE',
        message: { text: req.formattedText },
      }),
      secretsToScrub: [fb.pageAccessToken, fb.appSecret],
    });

    if (!httpRes.networkOk) {
      return {
        ok: false,
        statusCode: httpRes.statusCode,
        retryable: true,
        errorMessage: httpRes.errorText,
      };
    }

    const errObj = asPlainRecord(httpRes.json?.error);
    if (httpRes.statusCode >= 200 && httpRes.statusCode < 300 && !errObj) {
      const providerMessageId =
        typeof httpRes.json?.message_id === 'string'
          ? httpRes.json.message_id
          : null;
      this.lastLiveOutboundAt.set(
        ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
        new Date().toISOString(),
      );
      return {
        ok: true,
        statusCode: httpRes.statusCode,
        providerMessageId,
      };
    }

    const apiMsg =
      typeof errObj?.message === 'string'
        ? errObj.message
        : `Meta Graph API error (HTTP ${httpRes.statusCode})`;
    return {
      ok: false,
      statusCode: httpRes.statusCode,
      retryable: isRetryableHttpStatus(httpRes.statusCode),
      errorMessage: scrubSecretsFromText(apiMsg, [
        fb.pageAccessToken,
        fb.appSecret,
      ]),
    };
  }

  private canAutoRefreshZalo(): boolean {
    const z = this.state.zaloOa;
    return Boolean(z.refreshToken && z.appId && z.appSecret);
  }

  private async refreshZaloAccessTokenSingleFlight(): Promise<string | null> {
    if (!this.canAutoRefreshZalo()) {
      return null;
    }
    if (this.zaloRefreshInFlight) {
      return this.zaloRefreshInFlight;
    }

    this.zaloRefreshInFlight = (async (): Promise<string | null> => {
      const z = this.state.zaloOa;
      const url = `${this.resolveZaloOauthBaseUrl()}/v4/oa/access_token`;
      const formBody = new URLSearchParams({
        refresh_token: z.refreshToken,
        app_id: z.appId,
        grant_type: 'refresh_token',
      }).toString();

      const httpRes = await this.performJsonFetch({
        url,
        method: 'POST',
        headers: {
          secret_key: z.appSecret,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: formBody,
        secretsToScrub: [z.appSecret, z.refreshToken, z.accessToken],
      });

      if (!httpRes.networkOk || httpRes.statusCode < 200 || httpRes.statusCode >= 300) {
        this.logger.warn(
          { statusCode: httpRes.statusCode },
          'Zalo OA OAuth v4 access_token auto-refresh failed',
        );
        return null;
      }

      const nextAccess =
        typeof httpRes.json?.access_token === 'string'
          ? httpRes.json.access_token.trim()
          : '';
      const nextRefresh =
        typeof httpRes.json?.refresh_token === 'string'
          ? httpRes.json.refresh_token.trim()
          : '';

      if (!nextAccess) {
        return null;
      }

      this.state.zaloOa.accessToken = nextAccess;
      this.config.omnichannelZaloAccessToken = nextAccess;
      const expiresInSec = Math.max(3600, Number(httpRes.json?.expires_in ?? 90_000));
      const tokenExpiresAt = new Date(Date.now() + expiresInSec * 1000).toISOString();
      this.state.zaloOa.tokenExpiresAt = tokenExpiresAt;
      if (nextRefresh) {
        this.state.zaloOa.refreshToken = nextRefresh;
        this.config.omnichannelZaloRefreshToken = nextRefresh;
      }

      await this.persistOmnichannelPatchToVault({
        zaloOa: {
          accessToken: nextAccess,
          ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
          tokenExpiresAt,
        },
      });

      if (this.envFilePathOverride && this.envFilePathOverride.trim().length > 0) {
        const envToSave: Record<string, string> = {
          OMNICHANNEL_ZALO_ACCESS_TOKEN: nextAccess,
          ...(nextRefresh ? { OMNICHANNEL_ZALO_REFRESH_TOKEN: nextRefresh } : {}),
        };
        await upsertOmnichannelEnvFile(this.envFilePathOverride.trim(), envToSave).catch(
          () => undefined,
        );
      }

      return nextAccess;
    })().finally(() => {
      this.zaloRefreshInFlight = null;
    });

    return this.zaloRefreshInFlight;
  }

  private async sendZaloOa(
    req: OutboundTransportRequest,
  ): Promise<OutboundTransportResult> {
    await this.ensureFreshPlatformToken(ExternalMarketplacePlatform.ZALO_OA);
    if (!this.state.zaloOa.accessToken && this.canAutoRefreshZalo()) {
      await this.refreshZaloAccessTokenSingleFlight();
    }

    if (!this.state.zaloOa.accessToken) {
      return {
        ok: false,
        statusCode: 503,
        retryable: false,
        errorMessage:
          'MISSING_LIVE_API_CREDENTIALS: Chưa kết nối Mã truy cập Zalo Official Account trong Trung tâm Cài đặt Đại lý.',
      };
    }

    const zaloUserId = await this.resolveRecipientId(
      OmnichannelPlatform.ZALO_OA,
      req.externalThreadId,
      req.externalRecipientId,
    );
    if (!zaloUserId) {
      return {
        ok: false,
        statusCode: 400,
        retryable: false,
        errorMessage:
          'UNRESOLVABLE_RECIPIENT_ID: Unable to resolve Zalo OA user_id for thread.',
      };
    }

    const url = `${this.resolveZaloOpenApiBaseUrl()}/v3.0/oa/message/cs`;
    const payloadStr = JSON.stringify({
      recipient: { user_id: zaloUserId },
      message: { text: req.formattedText },
    });

    const executeSend = async (accessToken: string) =>
      this.performJsonFetch({
        url,
        method: 'POST',
        headers: {
          access_token: accessToken,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: payloadStr,
        secretsToScrub: [
          accessToken,
          this.state.zaloOa.refreshToken,
          this.state.zaloOa.appSecret,
          this.state.zaloOa.oaSecret,
        ],
      });

    let httpRes = await executeSend(this.state.zaloOa.accessToken);
    if (!httpRes.networkOk) {
      return {
        ok: false,
        statusCode: httpRes.statusCode,
        retryable: true,
        errorMessage: httpRes.errorText,
      };
    }

    let zaloErrCode = Number(httpRes.json?.error ?? -1);
    if (
      (zaloErrCode === -216 || httpRes.statusCode === 401) &&
      this.canAutoRefreshZalo()
    ) {
      const refreshedToken = await this.refreshZaloAccessTokenSingleFlight();
      if (refreshedToken) {
        httpRes = await executeSend(refreshedToken);
        if (!httpRes.networkOk) {
          return {
            ok: false,
            statusCode: httpRes.statusCode,
            retryable: true,
            errorMessage: httpRes.errorText,
          };
        }
        zaloErrCode = Number(httpRes.json?.error ?? -1);
      }
    }

    if (
      httpRes.statusCode >= 200 &&
      httpRes.statusCode < 300 &&
      zaloErrCode === 0
    ) {
      const dataObj = asPlainRecord(httpRes.json?.data);
      const providerMessageId =
        typeof dataObj?.message_id === 'string' ? dataObj.message_id : null;
      this.lastLiveOutboundAt.set(
        ExternalMarketplacePlatform.ZALO_OA,
        new Date().toISOString(),
      );
      return {
        ok: true,
        statusCode: httpRes.statusCode,
        providerMessageId,
      };
    }

    const effectiveStatus =
      httpRes.statusCode >= 400
        ? httpRes.statusCode
        : zaloErrCode === -216
          ? 401
          : 400;
    const errMsg =
      typeof httpRes.json?.message === 'string'
        ? `Zalo OA error ${zaloErrCode}: ${httpRes.json.message}`
        : `Zalo OA API error (HTTP ${httpRes.statusCode}, code=${zaloErrCode})`;

    return {
      ok: false,
      statusCode: effectiveStatus,
      retryable: isRetryableHttpStatus(effectiveStatus),
      errorMessage: scrubSecretsFromText(errMsg, [
        this.state.zaloOa.accessToken,
        this.state.zaloOa.refreshToken,
        this.state.zaloOa.appSecret,
      ]),
    };
  }

  private async sendShopeeShop(
    req: OutboundTransportRequest,
  ): Promise<OutboundTransportResult> {
    await this.ensureFreshPlatformToken(ExternalMarketplacePlatform.SHOPEE_SHOP);
    const shp = this.state.shopeeShop;
    const missing: string[] = [];
    if (!shp.partnerId) missing.push('Mã đối tác Shopee');
    if (!shp.partnerKey) missing.push('Khóa bí mật Shopee');
    if (!shp.shopId) missing.push('Mã gian hàng Shopee');
    if (!shp.accessToken) missing.push('Mã truy cập Shopee');

    if (missing.length > 0) {
      return {
        ok: false,
        statusCode: 503,
        retryable: false,
        errorMessage: `MISSING_LIVE_API_CREDENTIALS: Thiếu ${missing.join(', ')} trong Trung tâm Cài đặt Đại lý.`,
      };
    }

    const buyerId = await this.resolveRecipientId(
      OmnichannelPlatform.SHOPEE_SHOP,
      req.externalThreadId,
      req.externalRecipientId,
    );
    if (!buyerId) {
      return {
        ok: false,
        statusCode: 400,
        retryable: false,
        errorMessage:
          'UNRESOLVABLE_RECIPIENT_ID: Unable to resolve Shopee buyer to_id for thread.',
      };
    }

    const apiPath = '/api/v2/sellerchat/send_message';
    const timestamp = Math.floor(Date.now() / 1000);
    const sign = computeShopeeV2Sign(
      shp.partnerKey,
      shp.partnerId,
      apiPath,
      timestamp,
      shp.accessToken,
      shp.shopId,
    );
    const qs = new URLSearchParams({
      partner_id: shp.partnerId,
      timestamp: String(timestamp),
      access_token: shp.accessToken,
      shop_id: shp.shopId,
      sign,
    }).toString();
    const url = `${this.resolveShopeeBaseUrl()}${apiPath}?${qs}`;

    const toIdValue: number | string = /^\d+$/.test(buyerId)
      ? Number(buyerId)
      : buyerId;

    const httpRes = await this.performJsonFetch({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        to_id: toIdValue,
        message_type: 'text',
        content: { text: req.formattedText },
      }),
      secretsToScrub: [shp.partnerKey, shp.accessToken, shp.refreshToken],
    });

    if (!httpRes.networkOk) {
      return {
        ok: false,
        statusCode: httpRes.statusCode,
        retryable: true,
        errorMessage: httpRes.errorText,
      };
    }

    const shopeeError =
      typeof httpRes.json?.error === 'string' ? httpRes.json.error.trim() : '';
    if (
      httpRes.statusCode >= 200 &&
      httpRes.statusCode < 300 &&
      !shopeeError
    ) {
      const respObj = asPlainRecord(httpRes.json?.response);
      const rawMsgId = respObj?.message_id;
      const providerMessageId =
        rawMsgId !== undefined && rawMsgId !== null && String(rawMsgId).trim()
          ? String(rawMsgId).trim()
          : null;
      this.lastLiveOutboundAt.set(
        ExternalMarketplacePlatform.SHOPEE_SHOP,
        new Date().toISOString(),
      );
      return {
        ok: true,
        statusCode: httpRes.statusCode,
        providerMessageId,
      };
    }

    const effectiveStatus =
      httpRes.statusCode >= 400 ? httpRes.statusCode : 400;
    const errMsg =
      typeof httpRes.json?.message === 'string' && httpRes.json.message.trim()
        ? `Shopee API error (${shopeeError || httpRes.statusCode}): ${httpRes.json.message}`
        : `Shopee API error (${shopeeError || `HTTP ${httpRes.statusCode}`})`;

    return {
      ok: false,
      statusCode: effectiveStatus,
      retryable: isRetryableHttpStatus(effectiveStatus),
      errorMessage: scrubSecretsFromText(errMsg, [
        shp.partnerKey,
        shp.accessToken,
        shp.refreshToken,
      ]),
    };
  }

  private async sendTiktokShop(
    req: OutboundTransportRequest,
  ): Promise<OutboundTransportResult> {
    await this.ensureFreshPlatformToken(ExternalMarketplacePlatform.TIKTOK_SHOP);
    const tts = this.state.tiktokShop;
    const missing: string[] = [];
    if (!tts.appKey) missing.push('Mã ứng dụng TikTok Shop');
    if (!tts.appSecret) missing.push('Khóa bí mật TikTok Shop');
    if (!tts.shopCipher) missing.push('Mã định danh gian hàng TikTok Shop');
    if (!tts.accessToken) missing.push('Mã truy cập TikTok Shop');

    if (missing.length > 0) {
      return {
        ok: false,
        statusCode: 503,
        retryable: false,
        errorMessage: `MISSING_LIVE_API_CREDENTIALS: Thiếu ${missing.join(', ')} trong Trung tâm Cài đặt Đại lý.`,
      };
    }

    const conversationId = this.resolveTiktokConversationId(req.externalThreadId);
    if (!conversationId) {
      return {
        ok: false,
        statusCode: 400,
        retryable: false,
        errorMessage:
          'UNRESOLVABLE_RECIPIENT_ID: Unable to resolve TikTok Shop conversation_id.',
      };
    }

    const apiPath = `/customer_service/202309/conversations/${encodeURIComponent(conversationId)}/messages`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const query: Record<string, string> = {
      app_key: tts.appKey,
      shop_cipher: tts.shopCipher,
      timestamp,
    };
    const bodyJson = JSON.stringify({
      type: 'TEXT',
      content: JSON.stringify({ content: req.formattedText }),
    });
    const sign = computeTikTokShop202309Sign(
      tts.appSecret,
      apiPath,
      query,
      bodyJson,
    );
    const qs = new URLSearchParams({
      ...query,
      sign,
    }).toString();
    const url = `${this.resolveTiktokBaseUrl()}${apiPath}?${qs}`;

    const httpRes = await this.performJsonFetch({
      url,
      method: 'POST',
      headers: {
        'x-tts-access-token': tts.accessToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: bodyJson,
      secretsToScrub: [tts.appSecret, tts.accessToken, tts.shopCipher],
    });

    if (!httpRes.networkOk) {
      return {
        ok: false,
        statusCode: httpRes.statusCode,
        retryable: true,
        errorMessage: httpRes.errorText,
      };
    }

    const code = Number(httpRes.json?.code ?? -1);
    if (httpRes.statusCode >= 200 && httpRes.statusCode < 300 && code === 0) {
      const dataObj = asPlainRecord(httpRes.json?.data);
      const providerMessageId =
        typeof dataObj?.msg_id === 'string'
          ? dataObj.msg_id
          : dataObj?.msg_id !== undefined && dataObj?.msg_id !== null
            ? String(dataObj.msg_id)
            : null;
      this.lastLiveOutboundAt.set(
        ExternalMarketplacePlatform.TIKTOK_SHOP,
        new Date().toISOString(),
      );
      return {
        ok: true,
        statusCode: httpRes.statusCode,
        providerMessageId,
      };
    }

    const effectiveStatus =
      httpRes.statusCode >= 400 ? httpRes.statusCode : 400;
    const errMsg =
      typeof httpRes.json?.message === 'string' && httpRes.json.message.trim()
        ? `TikTok Shop API error (${code}): ${httpRes.json.message}`
        : `TikTok Shop API error (HTTP ${httpRes.statusCode}, code=${code})`;

    return {
      ok: false,
      statusCode: effectiveStatus,
      retryable: isRetryableHttpStatus(effectiveStatus),
      errorMessage: scrubSecretsFromText(errMsg, [
        tts.appSecret,
        tts.accessToken,
        tts.shopCipher,
      ]),
    };
  }

  // ==========================================================================
  // 4. Live Platform Connection Probes (`POST /connectors/:platform/probe`)
  // ==========================================================================

  async probePlatform(
    platform: ExternalMarketplacePlatformValue,
  ): Promise<ProbeOmnichannelConnectorResponse> {
    return this.probePlatformConnection(platform);
  }

  async probePlatformConnection(
    platform: ExternalMarketplacePlatformValue,
  ): Promise<ProbeOmnichannelConnectorResponse> {
    await this.ensureFreshPlatformToken(platform);
    let rawResult: ProbeOmnichannelConnectorResponse;
    switch (platform) {
      case ExternalMarketplacePlatform.FACEBOOK_MESSENGER:
        rawResult = await this.probeFacebookMessenger();
        break;
      case ExternalMarketplacePlatform.ZALO_OA:
        rawResult = await this.probeZaloOa();
        break;
      case ExternalMarketplacePlatform.SHOPEE_SHOP:
        rawResult = await this.probeShopeeShop();
        break;
      case ExternalMarketplacePlatform.TIKTOK_SHOP:
        rawResult = await this.probeTiktokShop();
        break;
    }

    const validated = ProbeOmnichannelConnectorResponseSchema.parse(rawResult);
    if (validated.ok && validated.accountName) {
      switch (platform) {
        case ExternalMarketplacePlatform.FACEBOOK_MESSENGER:
          this.state.facebookMessenger.connectedAccountName = validated.accountName;
          break;
        case ExternalMarketplacePlatform.ZALO_OA:
          this.state.zaloOa.connectedAccountName = validated.accountName;
          break;
        case ExternalMarketplacePlatform.SHOPEE_SHOP:
          this.state.shopeeShop.connectedAccountName = validated.accountName;
          break;
        case ExternalMarketplacePlatform.TIKTOK_SHOP:
          this.state.tiktokShop.connectedAccountName = validated.accountName;
          break;
      }
    }
    this.lastProbeResults.set(platform, {
      ok: validated.ok,
      checkedAt: validated.checkedAt,
      accountId: validated.accountId,
      accountName: validated.accountName,
      latencyMs: validated.latencyMs,
      error: validated.error,
    });
    return validated;
  }

  private async probeFacebookMessenger(): Promise<ProbeOmnichannelConnectorResponse> {
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();
    const fb = this.state.facebookMessenger;

    if (!fb.pageAccessToken) {
      return {
        platform: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
        ok: false,
        statusCode: 503,
        accountId: null,
        accountName: null,
        latencyMs: 0,
        checkedAt,
        error:
          'Chưa kết nối Mã truy cập Trang Facebook. Vui lòng bấm Kết nối nhanh hoặc dán khóa truy cập trong ngăn Cấu hình.',
      };
    }

    const version = sanitizeMetaGraphVersion(fb.graphApiVersion);
    const url = `${this.resolveMetaGraphBaseUrl()}/${version}/me?fields=id,name`;
    const httpRes = await this.performJsonFetch({
      url,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${fb.pageAccessToken}`,
        Accept: 'application/json',
      },
      secretsToScrub: [fb.pageAccessToken, fb.appSecret],
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (!httpRes.networkOk) {
      return {
        platform: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
        ok: false,
        statusCode: httpRes.statusCode,
        accountId: null,
        accountName: null,
        latencyMs,
        checkedAt,
        error: httpRes.errorText,
      };
    }

    const errObj = asPlainRecord(httpRes.json?.error);
    if (
      httpRes.statusCode >= 200 &&
      httpRes.statusCode < 300 &&
      !errObj &&
      httpRes.json?.id
    ) {
      return {
        platform: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
        ok: true,
        statusCode: httpRes.statusCode,
        accountId: String(httpRes.json.id),
        accountName:
          typeof httpRes.json.name === 'string' ? httpRes.json.name : null,
        latencyMs,
        checkedAt,
        error: null,
      };
    }

    const apiErr =
      typeof errObj?.message === 'string'
        ? errObj.message
        : `Meta Graph probe failed (HTTP ${httpRes.statusCode})`;
    return {
      platform: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
      ok: false,
      statusCode: httpRes.statusCode >= 400 ? httpRes.statusCode : 401,
      accountId: null,
      accountName: null,
      latencyMs,
      checkedAt,
      error: scrubSecretsFromText(apiErr, [fb.pageAccessToken, fb.appSecret]),
    };
  }

  private async probeZaloOa(): Promise<ProbeOmnichannelConnectorResponse> {
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();

    if (!this.state.zaloOa.accessToken && this.canAutoRefreshZalo()) {
      await this.refreshZaloAccessTokenSingleFlight();
    }

    if (!this.state.zaloOa.accessToken) {
      return {
        platform: ExternalMarketplacePlatform.ZALO_OA,
        ok: false,
        statusCode: 503,
        accountId: null,
        accountName: null,
        latencyMs: 0,
        checkedAt,
        error:
          'Chưa kết nối Mã truy cập Zalo Official Account. Vui lòng bấm Kết nối nhanh hoặc dán khóa truy cập trong ngăn Cấu hình.',
      };
    }

    const url = `${this.resolveZaloOpenApiBaseUrl()}/v2.0/oa/getoa`;
    const runGetOa = async (token: string) =>
      this.performJsonFetch({
        url,
        method: 'GET',
        headers: {
          access_token: token,
          Accept: 'application/json',
        },
        secretsToScrub: [
          token,
          this.state.zaloOa.refreshToken,
          this.state.zaloOa.appSecret,
        ],
      });

    let httpRes = await runGetOa(this.state.zaloOa.accessToken);
    if (
      httpRes.networkOk &&
      (Number(httpRes.json?.error) === -216 || httpRes.statusCode === 401) &&
      this.canAutoRefreshZalo()
    ) {
      const refreshed = await this.refreshZaloAccessTokenSingleFlight();
      if (refreshed) {
        httpRes = await runGetOa(refreshed);
      }
    }
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (!httpRes.networkOk) {
      return {
        platform: ExternalMarketplacePlatform.ZALO_OA,
        ok: false,
        statusCode: httpRes.statusCode,
        accountId: null,
        accountName: null,
        latencyMs,
        checkedAt,
        error: httpRes.errorText,
      };
    }

    const zaloErr = Number(httpRes.json?.error ?? -1);
    if (httpRes.statusCode >= 200 && httpRes.statusCode < 300 && zaloErr === 0) {
      const dataObj = asPlainRecord(httpRes.json?.data);
      return {
        platform: ExternalMarketplacePlatform.ZALO_OA,
        ok: true,
        statusCode: httpRes.statusCode,
        accountId:
          dataObj?.oa_id !== undefined && dataObj?.oa_id !== null
            ? String(dataObj.oa_id)
            : null,
        accountName:
          typeof dataObj?.name === 'string' ? dataObj.name : null,
        latencyMs,
        checkedAt,
        error: null,
      };
    }

    const errMsg =
      typeof httpRes.json?.message === 'string'
        ? `Zalo OA error ${zaloErr}: ${httpRes.json.message}`
        : `Zalo OA probe failed (HTTP ${httpRes.statusCode}, code=${zaloErr})`;

    return {
      platform: ExternalMarketplacePlatform.ZALO_OA,
      ok: false,
      statusCode: httpRes.statusCode >= 400 ? httpRes.statusCode : 401,
      accountId: null,
      accountName: null,
      latencyMs,
      checkedAt,
      error: scrubSecretsFromText(errMsg, [
        this.state.zaloOa.accessToken,
        this.state.zaloOa.refreshToken,
        this.state.zaloOa.appSecret,
      ]),
    };
  }

  private async probeShopeeShop(): Promise<ProbeOmnichannelConnectorResponse> {
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();
    const shp = this.state.shopeeShop;

    const missing: string[] = [];
    if (!shp.partnerId) missing.push('Mã đối tác');
    if (!shp.partnerKey) missing.push('Khóa bí mật đối tác');
    if (!shp.shopId) missing.push('Mã gian hàng');
    if (!shp.accessToken) missing.push('Mã truy cập');

    if (missing.length > 0) {
      return {
        platform: ExternalMarketplacePlatform.SHOPEE_SHOP,
        ok: false,
        statusCode: 503,
        accountId: null,
        accountName: null,
        latencyMs: 0,
        checkedAt,
        error: `Chưa cấu hình đầy đủ thông tin Shopee Shop (thiếu: ${missing.join(', ')}).`,
      };
    }

    const apiPath = '/api/v2/shop/get_shop_info';
    const timestamp = Math.floor(Date.now() / 1000);
    const sign = computeShopeeV2Sign(
      shp.partnerKey,
      shp.partnerId,
      apiPath,
      timestamp,
      shp.accessToken,
      shp.shopId,
    );
    const qs = new URLSearchParams({
      partner_id: shp.partnerId,
      timestamp: String(timestamp),
      access_token: shp.accessToken,
      shop_id: shp.shopId,
      sign,
    }).toString();
    const url = `${this.resolveShopeeBaseUrl()}${apiPath}?${qs}`;

    const httpRes = await this.performJsonFetch({
      url,
      method: 'GET',
      headers: { Accept: 'application/json' },
      secretsToScrub: [shp.partnerKey, shp.accessToken, shp.refreshToken],
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (!httpRes.networkOk) {
      return {
        platform: ExternalMarketplacePlatform.SHOPEE_SHOP,
        ok: false,
        statusCode: httpRes.statusCode,
        accountId: null,
        accountName: null,
        latencyMs,
        checkedAt,
        error: httpRes.errorText,
      };
    }

    const shopeeError =
      typeof httpRes.json?.error === 'string' ? httpRes.json.error.trim() : '';
    if (
      httpRes.statusCode >= 200 &&
      httpRes.statusCode < 300 &&
      !shopeeError
    ) {
      const respObj = asPlainRecord(httpRes.json?.response);
      const shopName =
        typeof httpRes.json?.shop_name === 'string'
          ? httpRes.json.shop_name
          : typeof respObj?.shop_name === 'string'
            ? respObj.shop_name
            : null;
      return {
        platform: ExternalMarketplacePlatform.SHOPEE_SHOP,
        ok: true,
        statusCode: httpRes.statusCode,
        accountId: String(shp.shopId),
        accountName: shopName,
        latencyMs,
        checkedAt,
        error: null,
      };
    }

    const errMsg =
      typeof httpRes.json?.message === 'string' && httpRes.json.message.trim()
        ? `Shopee error (${shopeeError}): ${httpRes.json.message}`
        : `Shopee probe failed (${shopeeError || `HTTP ${httpRes.statusCode}`})`;

    return {
      platform: ExternalMarketplacePlatform.SHOPEE_SHOP,
      ok: false,
      statusCode: httpRes.statusCode >= 400 ? httpRes.statusCode : 401,
      accountId: null,
      accountName: null,
      latencyMs,
      checkedAt,
      error: scrubSecretsFromText(errMsg, [
        shp.partnerKey,
        shp.accessToken,
        shp.refreshToken,
      ]),
    };
  }

  private async probeTiktokShop(): Promise<ProbeOmnichannelConnectorResponse> {
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();
    const tts = this.state.tiktokShop;

    const missing: string[] = [];
    if (!tts.appKey) missing.push('Mã ứng dụng');
    if (!tts.appSecret) missing.push('Khóa bí mật');
    if (!tts.accessToken) missing.push('Mã truy cập');

    if (missing.length > 0) {
      return {
        platform: ExternalMarketplacePlatform.TIKTOK_SHOP,
        ok: false,
        statusCode: 503,
        accountId: null,
        accountName: null,
        latencyMs: 0,
        checkedAt,
        error: `Chưa cấu hình đầy đủ thông tin TikTok Shop (thiếu: ${missing.join(', ')}).`,
      };
    }

    const apiPath = '/authorization/202309/shops';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const query: Record<string, string> = {
      app_key: tts.appKey,
      timestamp,
    };
    const sign = computeTikTokShop202309Sign(tts.appSecret, apiPath, query, '');
    const qs = new URLSearchParams({
      ...query,
      sign,
    }).toString();
    const url = `${this.resolveTiktokBaseUrl()}${apiPath}?${qs}`;

    const httpRes = await this.performJsonFetch({
      url,
      method: 'GET',
      headers: {
        'x-tts-access-token': tts.accessToken,
        Accept: 'application/json',
      },
      secretsToScrub: [tts.appSecret, tts.accessToken, tts.shopCipher],
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (!httpRes.networkOk) {
      return {
        platform: ExternalMarketplacePlatform.TIKTOK_SHOP,
        ok: false,
        statusCode: httpRes.statusCode,
        accountId: null,
        accountName: null,
        latencyMs,
        checkedAt,
        error: httpRes.errorText,
      };
    }

    const code = Number(httpRes.json?.code ?? -1);
    if (httpRes.statusCode >= 200 && httpRes.statusCode < 300 && code === 0) {
      const dataObj = asPlainRecord(httpRes.json?.data);
      const shops = Array.isArray(dataObj?.shops) ? dataObj.shops : [];
      const firstShop = asPlainRecord(shops[0]);
      return {
        platform: ExternalMarketplacePlatform.TIKTOK_SHOP,
        ok: true,
        statusCode: httpRes.statusCode,
        accountId:
          firstShop?.id !== undefined && firstShop?.id !== null
            ? String(firstShop.id)
            : null,
        accountName:
          typeof firstShop?.name === 'string' ? firstShop.name : null,
        latencyMs,
        checkedAt,
        error: null,
      };
    }

    const errMsg =
      typeof httpRes.json?.message === 'string' && httpRes.json.message.trim()
        ? `TikTok Shop error (${code}): ${httpRes.json.message}`
        : `TikTok Shop probe failed (HTTP ${httpRes.statusCode}, code=${code})`;

    return {
      platform: ExternalMarketplacePlatform.TIKTOK_SHOP,
      ok: false,
      statusCode: httpRes.statusCode >= 400 ? httpRes.statusCode : 401,
      accountId: null,
      accountName: null,
      latencyMs,
      checkedAt,
      error: scrubSecretsFromText(errMsg, [
        tts.appSecret,
        tts.accessToken,
        tts.shopCipher,
      ]),
    };
  }

  // ==========================================================================
  // 5. Strict Anti-SSRF Transport & .env File Path Guard
  // ==========================================================================

  private isTestRuntime(): boolean {
    return (
      this.config.nodeEnv.trim().toLowerCase() === 'test' ||
      (process.env.NODE_ENV ?? '').trim().toLowerCase() === 'test' ||
      process.env.VITEST === 'true'
    );
  }

  private canAutoPersistRefreshedTokensToEnv(): boolean {
    if (this.envFilePathOverride && this.envFilePathOverride.trim().length > 0) {
      return true;
    }
    return !this.isTestRuntime();
  }

  private resolveTargetEnvFilePath(): string {
    if (this.envFilePathOverride && this.envFilePathOverride.trim().length > 0) {
      return this.envFilePathOverride.trim();
    }
    if (this.isTestRuntime()) {
      throw new Error(
        'Refusing to mutate workspace root .env during tests without OMNICHANNEL_CONNECTORS_ENV_FILE_PATH_TOKEN override.',
      );
    }
    return resolveDefaultWorkspaceEnvPath();
  }

  private resolveMetaGraphBaseUrl(): string {
    if (this.isTestRuntime() && this.testBaseUrlOverrides.metaGraphBaseUrl) {
      return this.testBaseUrlOverrides.metaGraphBaseUrl.replace(/\/+$/, '');
    }
    return 'https://graph.facebook.com';
  }

  private resolveZaloOpenApiBaseUrl(): string {
    if (this.isTestRuntime() && this.testBaseUrlOverrides.zaloOpenApiBaseUrl) {
      return this.testBaseUrlOverrides.zaloOpenApiBaseUrl.replace(/\/+$/, '');
    }
    return 'https://openapi.zalo.me';
  }

  private resolveZaloOauthBaseUrl(): string {
    if (this.isTestRuntime() && this.testBaseUrlOverrides.zaloOauthBaseUrl) {
      return this.testBaseUrlOverrides.zaloOauthBaseUrl.replace(/\/+$/, '');
    }
    return 'https://oauth.zaloapp.com';
  }

  private resolveShopeeBaseUrl(): string {
    if (this.isTestRuntime() && this.testBaseUrlOverrides.shopeeApiBaseUrl) {
      return this.testBaseUrlOverrides.shopeeApiBaseUrl.replace(/\/+$/, '');
    }
    return (
      this.state.shopeeShop.apiBaseUrl || DEFAULT_OMNICHANNEL_SHOPEE_API_BASE_URL
    ).replace(/\/+$/, '');
  }

  private resolveTiktokBaseUrl(): string {
    if (this.isTestRuntime() && this.testBaseUrlOverrides.tiktokApiBaseUrl) {
      return this.testBaseUrlOverrides.tiktokApiBaseUrl.replace(/\/+$/, '');
    }
    return (
      this.state.tiktokShop.apiBaseUrl || DEFAULT_OMNICHANNEL_TIKTOK_API_BASE_URL
    ).replace(/\/+$/, '');
  }

  private validateConfigurablePlatformBaseUrl(
    rawUrl: string,
    allowedHostsForPlatform: readonly string[],
    fieldName: string,
    correlationId?: string,
  ): string {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `URL API "${fieldName}" không hợp lệ.`,
          { field: fieldName },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    if (
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      (parsed.pathname !== '/' && parsed.pathname !== '')
    ) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `URL API "${fieldName}" chỉ chấp nhận origin gốc hợp lệ (không có đường dẫn phụ, query hoặc thông tin xác thực).`,
          { field: fieldName },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    const hostname = parsed.hostname.toLowerCase();
    if (
      this.isTestRuntime() &&
      parsed.protocol === 'http:' &&
      hostname === '127.0.0.1' &&
      /^\d+$/.test(parsed.port)
    ) {
      return `http://127.0.0.1:${parsed.port}`;
    }

    if (
      parsed.protocol !== 'https:' ||
      (parsed.port !== '' && parsed.port !== '443') ||
      !allowedHostsForPlatform.includes(hostname)
    ) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `Chặn SSRF: "${fieldName}" chỉ cho phép HTTPS host chính thức [${allowedHostsForPlatform.join(', ')}].`,
          { field: fieldName, allowedHosts: allowedHostsForPlatform },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    return `https://${hostname}`;
  }

  assertAllowedPlatformApiUrl(targetUrl: string): URL {
    const parsed = new URL(targetUrl);
    if (parsed.username !== '' || parsed.password !== '') {
      throw new Error(
        'SSRF_BLOCKED_PLATFORM_API_URL: Embedded credentials forbidden.',
      );
    }
    const hostname = parsed.hostname.toLowerCase();
    if (
      parsed.protocol === 'https:' &&
      (parsed.port === '' || parsed.port === '443') &&
      ALLOWED_LIVE_PLATFORM_API_HOSTS.has(hostname)
    ) {
      return parsed;
    }

    if (
      this.isTestRuntime() &&
      parsed.protocol === 'http:' &&
      hostname === '127.0.0.1' &&
      /^\d+$/.test(parsed.port)
    ) {
      return parsed;
    }

    throw new Error(
      `SSRF_BLOCKED_PLATFORM_API_URL: Disallowed outbound platform target "${parsed.protocol}//${hostname}${parsed.port ? `:${parsed.port}` : ''}".`,
    );
  }

  private async performJsonFetch(params: {
    url: string;
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    secretsToScrub: readonly string[];
  }): Promise<
    | {
        networkOk: true;
        statusCode: number;
        json: Record<string, unknown> | null;
      }
    | {
        networkOk: false;
        statusCode: number;
        errorText: string;
      }
  > {
    this.assertAllowedPlatformApiUrl(params.url);

    try {
      const resp = await fetch(params.url, {
        method: params.method,
        headers: params.headers,
        ...(params.body !== undefined ? { body: params.body } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(LIVE_PLATFORM_HTTP_TIMEOUT_MS),
      });

      const rawText = await resp.text();
      let parsedJson: Record<string, unknown> | null = null;
      if (rawText.trim().length > 0) {
        try {
          parsedJson = asPlainRecord(JSON.parse(rawText));
        } catch {
          parsedJson = null;
        }
      }

      return {
        networkOk: true,
        statusCode: resp.status,
        json: parsedJson,
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const isTimeout =
        rawMsg.toLowerCase().includes('timeout') ||
        rawMsg.toLowerCase().includes('abort');
      return {
        networkOk: false,
        statusCode: isTimeout ? 504 : 502,
        errorText: scrubSecretsFromText(
          `Network error contacting live platform API: ${rawMsg}`,
          params.secretsToScrub,
        ),
      };
    }
  }
}
