import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface LoadRootEnvResult {
  repoRoot: string;
  envPath: string | null;
  loadedKeys: string[];
}

export function findRepoRoot(startDir: string = process.cwd()): string {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 12; depth += 1) {
    if (fs.existsSync(path.join(current, 'pnpm-workspace.yaml'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  // Fallback: walk up to first directory with .env
  current = path.resolve(startDir);
  for (let depth = 0; depth < 12; depth += 1) {
    if (fs.existsSync(path.join(current, '.env'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return path.resolve(startDir);
}

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/**
 * Finds the monorepo root `.env` file and populates missing keys into `process.env`.
 * Never overrides environment variables that are already defined.
 */
export function loadRootEnv(startDir?: string): LoadRootEnvResult {
  const repoRoot = findRepoRoot(startDir);
  const envPath = path.join(repoRoot, '.env');
  const loadedKeys: string[] = [];

  if (!fs.existsSync(envPath)) {
    return { repoRoot, envPath: null, loadedKeys };
  }

  const content = fs.readFileSync(envPath, 'utf8');
  const lines = content.split(/\r?\n/);
  const fileEntries = new Map<string, string>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    const rawValue = trimmed.slice(eqIndex + 1);
    fileEntries.set(key, unquoteEnvValue(rawValue));
  }

  for (const [key, value] of fileEntries.entries()) {
    if (process.env[key] !== undefined) {
      continue;
    }
    process.env[key] = value;
    loadedKeys.push(key);
  }

  return { repoRoot, envPath, loadedKeys };
}

export const DEFAULT_LOCAL_CORS_ORIGINS: readonly string[] = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:4000',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'http://127.0.0.1:4000',
  'https://localhost',
  'https://admin.localhost',
] as const;

export interface IsolatedDatabaseTarget {
  envVar: string;
  url: string;
  configured: boolean;
  targetDatabase: string;
  dbName: string;
  host: string;
  port: number;
}

export interface ParseIsolatedDatabaseTargetOptions {
  envVar?: string;
  expectedDbName?: string;
  defaultPort?: number;
}

export function parseServicePort(
  raw: string | undefined,
  fallback: number,
  serviceName = '@atelier/service',
): number {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid port value "${raw}" for ${serviceName}.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid port value "${raw}" for ${serviceName}.`);
  }
  return parsed;
}

export const parsePort = parseServicePort;

export function parseIsolatedDatabaseTarget(
  rawUrl: string | undefined,
  fallbackUrl: string,
  expectedDbNameOrOptions?: string | ParseIsolatedDatabaseTargetOptions,
  envVarArg?: string,
): IsolatedDatabaseTarget {
  const opts: ParseIsolatedDatabaseTargetOptions =
    typeof expectedDbNameOrOptions === 'string'
      ? { expectedDbName: expectedDbNameOrOptions, envVar: envVarArg }
      : (expectedDbNameOrOptions ?? {});
  const envVar = opts.envVar ?? envVarArg ?? 'DATABASE_URL';
  const defaultPort = opts.defaultPort ?? 5432;
  const trimmedRaw = rawUrl?.trim() ?? '';
  const configured = trimmedRaw.length > 0;
  const effectiveUrl = configured ? trimmedRaw : fallbackUrl.trim();

  let fallbackDb = opts.expectedDbName ?? 'postgres';
  if (!opts.expectedDbName) {
    try {
      const parsedFallback = new URL(fallbackUrl);
      fallbackDb = parsedFallback.pathname.replace(/^\/+/, '').split('/')[0] || 'postgres';
    } catch {
      fallbackDb = 'postgres';
    }
  }

  try {
    const parsed = new URL(effectiveUrl);
    const dbName = parsed.pathname.replace(/^\/+/, '').split('/')[0] || fallbackDb;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort;
    return {
      envVar,
      url: effectiveUrl,
      configured,
      targetDatabase: dbName,
      dbName,
      host: parsed.hostname || '127.0.0.1',
      port: Number.isInteger(port) && port > 0 ? port : defaultPort,
    };
  } catch {
    return {
      envVar,
      url: fallbackUrl.trim(),
      configured: false,
      targetDatabase: fallbackDb,
      dbName: fallbackDb,
      host: '127.0.0.1',
      port: defaultPort,
    };
  }
}

function isProductionEnv(nodeEnv?: string, appEnv?: string): boolean {
  const n = (nodeEnv ?? process.env.NODE_ENV ?? 'development').trim().toLowerCase();
  const a = (appEnv ?? process.env.APP_ENV ?? '').trim().toLowerCase();
  return n === 'production' || a === 'production';
}

export function parseCorsOrigins(
  raw: string | undefined,
  defaults: readonly string[] = DEFAULT_LOCAL_CORS_ORIGINS,
  options?: { mergeDefaults?: boolean; nodeEnv?: string; appEnv?: string },
): string[] {
  const isProd = isProductionEnv(options?.nodeEnv, options?.appEnv);
  const mergeDefaults = options?.mergeDefaults ?? !isProd;
  const sanitize = (entries: readonly string[]): string[] =>
    entries
      .map((entry) => entry.trim().replace(/\/+$/, ''))
      .filter((entry) => Boolean(entry) && (!isProd || entry !== '*'));

  const normalizedDefaults = sanitize(defaults);
  const parsed = raw ? sanitize(raw.split(',')) : [];
  if (parsed.length === 0) {
    return mergeDefaults ? Array.from(new Set(normalizedDefaults)) : [];
  }
  return Array.from(
    new Set(mergeDefaults ? [...normalizedDefaults, ...parsed] : parsed),
  );
}

export interface AllowedCorsOriginOptions {
  nodeEnv?: string;
  appEnv?: string;
  allowLocalhostDevWildcard?: boolean;
}

export function isAllowedCorsOrigin(
  origin: string | undefined,
  allowedOrigins: readonly string[],
  nodeEnvOrOptions?: string | AllowedCorsOriginOptions,
): boolean {
  if (!origin) return true;
  const normalized = origin.trim().replace(/\/+$/, '');
  if (!normalized) return true;
  if (allowedOrigins.some((entry) => entry.trim().replace(/\/+$/, '') === normalized)) {
    return true;
  }

  const opts: AllowedCorsOriginOptions =
    typeof nodeEnvOrOptions === 'string'
      ? { nodeEnv: nodeEnvOrOptions }
      : (nodeEnvOrOptions ?? {});
  const nodeEnv = (opts.nodeEnv ?? process.env.NODE_ENV ?? 'development').trim().toLowerCase();
  const appEnv = (opts.appEnv ?? process.env.APP_ENV ?? '').trim().toLowerCase();
  const isProd = nodeEnv === 'production' || appEnv === 'production';
  const isStaging = nodeEnv === 'staging' || appEnv === 'staging';
  if (isProd || isStaging || opts.allowLocalhostDevWildcard === false) {
    return false;
  }

  if (/^https?:\/\/(localhost|127\.0\.0\.1):(3000|3001|400\d|401\d)$/i.test(normalized)) {
    return true;
  }
  if (/^https:\/\/([a-z0-9-]+\.)*localhost(:\d+)?$/i.test(normalized)) {
    return true;
  }
  // V-17: Remote dev origins (RFC1918 LAN, Dev Tunnels) are only auto-allowed in explicit development.
  if (nodeEnv !== 'development') {
    return false;
  }
  const lanMatch =
    /^https?:\/\/(192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}):(3000|3001|400\d|401\d)$/i.exec(
      normalized,
    );
  if (lanMatch && isValidIpv4Octets(lanMatch[1]!)) {
    return true;
  }
  if (/^https:\/\/[a-z0-9-]+-(3000|3001)\.[a-z0-9.-]+\.devtunnels\.ms$/i.test(normalized)) {
    return true;
  }
  return false;
}

function isValidIpv4Octets(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

/**
 * Detects the host's primary non-internal RFC1918 LAN IPv4 address for mobile/Wi-Fi testing:
 * prioritizes `192.168.*` (standard Wi-Fi/router LAN), then `10.*`, then `172.16-31.*`.
 */
export function detectPrimaryLanIpv4(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string | null {
  const bucket192: string[] = [];
  const bucket10: string[] = [];
  const bucket172: string[] = [];

  const entries = Object.entries(interfaces).sort(([a], [b]) => {
    const pref = (name: string) => (/^(en0|en1|eth0|wlan0|wi-?fi)$/i.test(name) ? 0 : 1);
    return pref(a) - pref(b);
  });

  for (const [, list] of entries) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      const fam = (info as { family?: string | number }).family;
      if ((fam !== 'IPv4' && fam !== 4) || info.internal || !info.address) continue;
      const addr = info.address.trim();
      if (!isValidIpv4Octets(addr)) continue;
      if (addr.startsWith('192.168.')) {
        bucket192.push(addr);
      } else if (addr.startsWith('10.')) {
        bucket10.push(addr);
      } else if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(addr)) {
        bucket172.push(addr);
      }
    }
  }

  return bucket192[0] ?? bucket10[0] ?? bucket172[0] ?? null;
}

/**
 * Normalizes a public URL or Origin into a clean Storefront origin (`http(s)://host[:port]`):
 * - Rejects loopback/wildcard hosts (`localhost`, `127.0.0.1`, `::1`, `0.0.0.0`).
 * - Rewrites VS Code Dev Tunnel Admin/BFF origins (`-3001.` / `-4000..4019.`) to `-3000.`.
 * - Rejects non-tunnel Admin/BFF service ports (`:3001`, `:4000..4019`).
 */
export function deriveStorefrontOriginFromPublicOrigin(
  rawUrlOrOrigin?: string | null,
): string | null {
  if (typeof rawUrlOrOrigin !== 'string') return null;
  const trimmed = rawUrlOrOrigin.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password
  ) {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.localhost')
  ) {
    return null;
  }

  const tunnelRewrite = /^([a-z0-9-]+)-(3001|400\d|401\d)(\.[a-z0-9.-]+\.devtunnels\.ms)$/i.exec(
    host,
  );
  if (tunnelRewrite && parsed.protocol === 'https:') {
    return `https://${tunnelRewrite[1]!.toLowerCase()}-3000${tunnelRewrite[3]!.toLowerCase()}`;
  }

  if (parsed.port && (parsed.port === '3001' || /^40[01]\d$/.test(parsed.port))) {
    return null;
  }

  return parsed.origin;
}

export interface ResolveReachableStorefrontBaseUrlParams {
  configuredPublicUrl?: string | null;
  learnedPublicOrigin?: string | null;
  envStorefrontUrl?: string | null;
  defaultPort?: number;
}

export function resolveReachableStorefrontBaseUrl(
  params?: ResolveReachableStorefrontBaseUrlParams,
): string {
  const isProd = isProductionEnv();

  const fromConfigured = deriveStorefrontOriginFromPublicOrigin(params?.configuredPublicUrl);
  if (fromConfigured) return fromConfigured;

  const fromExplicitEnv = deriveStorefrontOriginFromPublicOrigin(params?.envStorefrontUrl);
  if (fromExplicitEnv) return fromExplicitEnv;

  const fromProcessEnv =
    deriveStorefrontOriginFromPublicOrigin(process.env.PUBLIC_STOREFRONT_URL) ??
    deriveStorefrontOriginFromPublicOrigin(process.env.STOREFRONT_URL) ??
    deriveStorefrontOriginFromPublicOrigin(process.env.NEXT_PUBLIC_STOREFRONT_URL);
  if (fromProcessEnv) return fromProcessEnv;

  // V-08: Never trust dynamically learned origins or LAN IP heuristics in production.
  if (!isProd) {
    const fromLearned = deriveStorefrontOriginFromPublicOrigin(params?.learnedPublicOrigin);
    if (fromLearned) return fromLearned;
  }

  const port =
    typeof params?.defaultPort === 'number' &&
    Number.isInteger(params.defaultPort) &&
    params.defaultPort > 0 &&
    params.defaultPort <= 65535
      ? params.defaultPort
      : 3000;

  if (!isProd) {
    const lanIp = detectPrimaryLanIpv4();
    if (lanIp) {
      return `http://${lanIp}:${port}`;
    }
  }

  return `http://localhost:${port}`;
}

const EMAIL_ORDER_VIEW_HMAC_CONTEXT = 'tryvibe:email-order-view:v1';
const DEFAULT_EMAIL_ORDER_TOKEN_TTL_SECONDS = 30 * 86_400;

function deriveEmailOrderSubkey(secret: string): Buffer {
  return crypto.createHmac('sha256', secret).update(EMAIL_ORDER_VIEW_HMAC_CONTEXT).digest();
}

export function createSignedEmailOrderViewToken(params: {
  orderCode: string;
  customerEmail: string;
  secret: string;
  ttlSeconds?: number;
  nowMs?: number;
}): string {
  const code = (params.orderCode ?? '').trim().toUpperCase();
  const email = (params.customerEmail ?? '').trim().toLowerCase();
  const secret = (params.secret ?? '').trim();
  if (!code || !email || !secret) {
    throw new Error(
      'createSignedEmailOrderViewToken requires non-empty orderCode, customerEmail, and secret.',
    );
  }
  const ttlSeconds =
    typeof params.ttlSeconds === 'number' &&
    Number.isFinite(params.ttlSeconds) &&
    params.ttlSeconds > 0
      ? Math.floor(params.ttlSeconds)
      : DEFAULT_EMAIL_ORDER_TOKEN_TTL_SECONDS;
  const nowUnix = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const expUnix = nowUnix + ttlSeconds;
  const subkey = deriveEmailOrderSubkey(secret);
  const sigHex32 = crypto
    .createHmac('sha256', subkey)
    .update(`${code}|${email}|${expUnix}`)
    .digest('hex')
    .slice(0, 32);
  return `${expUnix.toString(36)}.${sigHex32}`;
}

export function verifySignedEmailOrderViewToken(params: {
  token: string | null | undefined;
  orderCode: string;
  customerEmail: string | null | undefined;
  secret: string;
  nowMs?: number;
}): boolean {
  if (
    typeof params.token !== 'string' ||
    typeof params.orderCode !== 'string' ||
    typeof params.customerEmail !== 'string' ||
    typeof params.secret !== 'string'
  ) {
    return false;
  }
  const rawToken = params.token.trim();
  const code = params.orderCode.trim().toUpperCase();
  const email = params.customerEmail.trim().toLowerCase();
  const secret = params.secret.trim();
  if (!rawToken || !code || !email || !secret) {
    return false;
  }

  const match = /^([0-9a-z]{1,12})\.([0-9a-f]{32})$/i.exec(rawToken);
  if (!match) {
    return false;
  }
  const expPart = match[1]!.toLowerCase();
  const sigPart = match[2]!.toLowerCase();
  const expUnix = Number.parseInt(expPart, 36);
  const nowUnix = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (!Number.isSafeInteger(expUnix) || expUnix.toString(36) !== expPart || expUnix <= nowUnix) {
    return false;
  }

  const subkey = deriveEmailOrderSubkey(secret);
  const expectedBuf = crypto
    .createHmac('sha256', subkey)
    .update(`${code}|${email}|${expUnix}`)
    .digest()
    .subarray(0, 16);
  const providedBuf = Buffer.from(sigPart, 'hex');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}
