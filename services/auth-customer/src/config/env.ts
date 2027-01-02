import * as path from 'node:path';
import {
  DEFAULT_LOCAL_CORS_ORIGINS,
  findRepoRoot,
  loadRootEnv as loadWorkspaceRootEnv,
  parseCorsOrigins,
  parseIsolatedDatabaseTarget as parseSharedDatabaseTarget,
  parseServicePort,
} from '@atelier/db-client';
import { isProductionRuntime } from '@atelier/observability';

export { isProductionRuntime };

export const SERVICE_NAME = '@atelier/auth-customer';
export const BOUNDED_CONTEXT = 'auth-customer';
export const DEFAULT_PORT = 4001;
export const DATABASE_ENV_VAR = 'AUTH_DATABASE_URL';
export const EXPECTED_DATABASE_NAME = 'auth_db';

export const DEFAULT_AUTH_DATABASE_URL =
  'postgresql://svc_auth:Atelier_Auth2026!@127.0.0.1:5432/auth_db?schema=public';
export const DEFAULT_REDIS_URL = 'redis://:Atelier_Redis2026!@127.0.0.1:6379';
export const DEFAULT_SMTP_FROM = 'TryVibe Fashion Store <lebao01121@gmail.com>';
export const DEFAULT_MFA_ENCRYPTION_KEY = 'atelier_local_dev_mfa_encryption_key_2026';
export const DEFAULT_INTERNAL_SERVICE_SECRET = 'Atelier_Internal_Svc_2026!';
export const DEFAULT_TRUST_PROXY_CIDRS = ['127.0.0.1/32', '::1/128'] as const;

export const DEFAULT_MOBILE_ORIGINS = [
  'capacitor://localhost',
  'ionic://localhost',
  'http://localhost',
] as const;

export const DEFAULT_ALLOWED_ORIGINS = [
  ...DEFAULT_LOCAL_CORS_ORIGINS,
  ...DEFAULT_MOBILE_ORIGINS,
] as const;

export interface AuthCustomerConfig {
  serviceName: string;
  boundedContext: string;
  port: number;
  nodeEnv: string;
  appEnv?: string;
  repoRoot: string;
  database: {
    envVar: string;
    url: string;
    configured: boolean;
    targetDatabase: string;
    host: string;
    port: number;
  };
  redis: {
    url: string;
    password?: string;
    configured: boolean;
  };
  smtp: {
    host: string;
    port: number;
    secure: boolean;
    user?: string;
    pass?: string;
    from: string;
  };
  jwt: {
    keyDir: string;
    privateKeyFile?: string;
    accessTtlSeconds: number;
    refreshTtlSeconds: number;
    issuer: string;
  };
  security: {
    mfaEncryptionKey: string;
    internalServiceSecret: string;
    allowedOrigins: string[];
    trustedProxyCidrs: string[];
  };
  oauth: {
    google: {
      clientId: string;
      clientSecret: string;
      callbackUrl: string;
      enabled: boolean;
    };
    github: {
      clientId: string;
      clientSecret: string;
      callbackUrl: string;
      enabled: boolean;
    };
    adminExceptionEmails: string[];
    storefrontRedirectBase: string;
    adminRedirectBase: string;
  };
  infra: {
    redisConfigured: boolean;
    rabbitmqConfigured: boolean;
  };
  upstreams?: {
    orderRmaServiceUrl: string;
    paymentPromoServiceUrl?: string;
  };
  crm?: {
    rfmRecomputeIntervalMs: number;
  };
}

let envLoaded = false;

export function loadRootEnv(): void {
  if (envLoaded) {
    return;
  }
  envLoaded = true;
  loadWorkspaceRootEnv(__dirname);
}

function parseOptionalBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') {
    return false;
  }
  return fallback;
}

function parseAllowedOrigins(
  raw: string | undefined,
  nodeEnv: string = 'development',
  appEnv?: string,
): string[] {
  const isProd = isProductionRuntime(nodeEnv, appEnv ?? '');
  return parseCorsOrigins(raw, isProd ? [] : DEFAULT_ALLOWED_ORIGINS, {
    mergeDefaults: !isProd,
  }).filter((origin) => origin !== '*');
}

function parseEmailList(raw: string | undefined, fallback: readonly string[]): string[] {
  if (raw === undefined) {
    return [...fallback];
  }
  const unique = new Set<string>();
  for (const part of raw.split(',')) {
    const normalized = part.trim().toLowerCase();
    if (normalized) {
      unique.add(normalized);
    }
  }
  return [...unique];
}

function parseTrustProxyCidrs(raw: string | undefined): string[] {
  if (!raw || raw.trim() === '') {
    return [...DEFAULT_TRUST_PROXY_CIDRS];
  }
  const parsed = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return parsed.length > 0 ? [...new Set(parsed)] : [...DEFAULT_TRUST_PROXY_CIDRS];
}

function assertProductionSecretsFailClosed(params: {
  nodeEnv: string;
  appEnv?: string;
  rawMfaEncryptionKey: string | undefined;
  rawInternalServiceSecret: string | undefined;
  rawAuthDatabaseUrl: string | undefined;
  rawRedisUrl: string | undefined;
}): void {
  if (!isProductionRuntime(params.nodeEnv, params.appEnv ?? '')) {
    return;
  }

  const violations: string[] = [];

  const mfaKey = params.rawMfaEncryptionKey?.trim() || '';
  if (
    !mfaKey ||
    mfaKey === DEFAULT_MFA_ENCRYPTION_KEY ||
    /^atelier_local_dev/i.test(mfaKey)
  ) {
    violations.push('MFA_ENCRYPTION_KEY must be explicitly configured with a non-default secret in production');
  }

  const internalSecret = params.rawInternalServiceSecret?.trim() || '';
  if (
    !internalSecret ||
    internalSecret === DEFAULT_INTERNAL_SERVICE_SECRET ||
    /^atelier_local_dev/i.test(internalSecret)
  ) {
    violations.push(
      'INTERNAL_SERVICE_SECRET must be explicitly configured with a non-default secret in production',
    );
  }

  const authDbUrl = params.rawAuthDatabaseUrl?.trim() || '';
  if (
    !authDbUrl ||
    authDbUrl === DEFAULT_AUTH_DATABASE_URL ||
    authDbUrl.includes('Atelier_Auth2026!')
  ) {
    violations.push('AUTH_DATABASE_URL must be explicitly configured without dev default credentials in production');
  }

  const redisUrl = params.rawRedisUrl?.trim() || '';
  if (
    !redisUrl ||
    redisUrl === DEFAULT_REDIS_URL ||
    redisUrl.includes('Atelier_Redis2026!')
  ) {
    violations.push('REDIS_URL must be explicitly configured without dev default credentials in production');
  }

  if (violations.length > 0) {
    throw new Error(
      `Production fail-closed config check failed for ${SERVICE_NAME}: ${violations.join('; ')}.`,
    );
  }
}

export function loadAuthCustomerConfig(envOverride?: NodeJS.ProcessEnv): AuthCustomerConfig {
  if (!envOverride) {
    loadRootEnv();
  }
  const env = envOverride ?? process.env;
  const repoRoot = findRepoRoot(__dirname);
  const nodeEnv = env.NODE_ENV ?? 'development';
  const appEnv = (env.APP_ENV ?? '').trim();

  assertProductionSecretsFailClosed({
    nodeEnv,
    appEnv,
    rawMfaEncryptionKey: env.MFA_ENCRYPTION_KEY,
    rawInternalServiceSecret: env.INTERNAL_SERVICE_SECRET,
    rawAuthDatabaseUrl: env.AUTH_DATABASE_URL,
    rawRedisUrl: env.REDIS_URL,
  });

  const redisUrl = env.REDIS_URL?.trim() || DEFAULT_REDIS_URL;
  const redisPassword = env.REDIS_PASSWORD?.trim() || undefined;

  const smtpHost = env.SMTP_HOST?.trim() || '127.0.0.1';
  const smtpPort = parseServicePort(env.SMTP_PORT, 1025, SERVICE_NAME);
  const smtpSecure = parseOptionalBoolean(env.SMTP_SECURE, smtpPort === 465);
  const smtpUser = env.SMTP_USER?.trim() || undefined;
  const smtpPass = env.SMTP_PASS?.trim() || undefined;
  const smtpFrom = env.SMTP_FROM?.trim() || smtpUser || DEFAULT_SMTP_FROM;

  const googleClientId = env.GOOGLE_OAUTH_CLIENT_ID?.trim() || '';
  const googleClientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() || '';
  const googleCallbackUrl =
    env.GOOGLE_OAUTH_CALLBACK_URL?.trim() ||
    'http://localhost:4000/api/v1/auth/oauth/google/callback';

  const githubClientId = env.GITHUB_OAUTH_CLIENT_ID?.trim() || '';
  const githubClientSecret = env.GITHUB_OAUTH_CLIENT_SECRET?.trim() || '';
  const githubCallbackUrl =
    env.GITHUB_OAUTH_CALLBACK_URL?.trim() ||
    'http://localhost:4000/api/v1/auth/oauth/github/callback';

  const adminExceptionEmails = parseEmailList(env.OAUTH_ADMIN_EXCEPTION_EMAILS, []);
  const storefrontRedirectBase = (
    env.OAUTH_STOREFRONT_REDIRECT_BASE?.trim() ||
    env.NEXT_PUBLIC_STOREFRONT_URL?.trim() ||
    'http://localhost:3000'
  ).replace(/\/+$/, '');
  const adminRedirectBase = (
    env.OAUTH_ADMIN_REDIRECT_BASE?.trim() ||
    env.NEXT_PUBLIC_ADMIN_PORTAL_URL?.trim() ||
    'http://localhost:3001'
  ).replace(/\/+$/, '');

  return {
    serviceName: SERVICE_NAME,
    boundedContext: BOUNDED_CONTEXT,
    port: parseServicePort(env.AUTH_CUSTOMER_PORT ?? env.PORT, DEFAULT_PORT, SERVICE_NAME),
    nodeEnv,
    appEnv,
    repoRoot,
    database: parseSharedDatabaseTarget(
      env.AUTH_DATABASE_URL,
      DEFAULT_AUTH_DATABASE_URL,
      EXPECTED_DATABASE_NAME,
      DATABASE_ENV_VAR,
    ),
    redis: {
      url: redisUrl,
      ...(redisPassword ? { password: redisPassword } : {}),
      configured: Boolean(env.REDIS_URL?.trim()),
    },
    smtp: {
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      ...(smtpUser ? { user: smtpUser } : {}),
      ...(smtpPass ? { pass: smtpPass } : {}),
      from: smtpFrom,
    },
    jwt: {
      keyDir: path.join(repoRoot, '.secrets', 'jwt'),
      ...(env.JWT_PRIVATE_KEY_FILE?.trim()
        ? { privateKeyFile: env.JWT_PRIVATE_KEY_FILE.trim() }
        : {}),
      accessTtlSeconds: 15 * 60,
      refreshTtlSeconds: 7 * 24 * 60 * 60,
      issuer: 'atelier-auth-customer',
    },
    security: {
      mfaEncryptionKey:
        env.MFA_ENCRYPTION_KEY?.trim() ||
        env.JWT_ACCESS_SECRET?.trim() ||
        DEFAULT_MFA_ENCRYPTION_KEY,
      internalServiceSecret:
        env.INTERNAL_SERVICE_SECRET?.trim() || DEFAULT_INTERNAL_SERVICE_SECRET,
      allowedOrigins: parseAllowedOrigins(env.CORS_ALLOWED_ORIGINS, nodeEnv, appEnv),
      trustedProxyCidrs: parseTrustProxyCidrs(env.TRUST_PROXY_CIDRS),
    },
    oauth: {
      google: {
        clientId: googleClientId,
        clientSecret: googleClientSecret,
        callbackUrl: googleCallbackUrl,
        enabled: Boolean(googleClientId && googleClientSecret),
      },
      github: {
        clientId: githubClientId,
        clientSecret: githubClientSecret,
        callbackUrl: githubCallbackUrl,
        enabled: Boolean(githubClientId && githubClientSecret),
      },
      adminExceptionEmails,
      storefrontRedirectBase,
      adminRedirectBase,
    },
    infra: {
      redisConfigured: Boolean(env.REDIS_URL?.trim()),
      rabbitmqConfigured: Boolean(env.RABBITMQ_URL?.trim()),
    },
    upstreams: {
      orderRmaServiceUrl: (
        env.ORDER_RMA_SERVICE_URL?.trim() || 'http://127.0.0.1:4006'
      ).replace(/\/+$/, ''),
      paymentPromoServiceUrl: (
        env.PAYMENT_PROMO_SERVICE_URL?.trim() || 'http://127.0.0.1:4007'
      ).replace(/\/+$/, ''),
    },
    crm: {
      rfmRecomputeIntervalMs: (() => {
        const parsed = Number.parseInt(env.CRM_RFM_RECOMPUTE_INTERVAL_MS?.trim() || '', 10);
        return Number.isFinite(parsed) && parsed >= 30_000 ? parsed : 6 * 60 * 60 * 1000;
      })(),
    },
  };
}

export const AUTH_CONFIG_TOKEN = 'AUTH_CONFIG_TOKEN';
