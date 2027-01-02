import { existsSync, readFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import {
  ChatCryptoEngine,
  DEFAULT_OLLAMA_CHAT_NUM_PREDICT,
  DEFAULT_OLLAMA_EMBED_DIM,
  DEFAULT_OLLAMA_EMBED_MODEL,
  DEFAULT_OLLAMA_EMBED_NUM_GPU,
  DEFAULT_OLLAMA_FAST_MODEL,
  DEFAULT_OLLAMA_KEEP_ALIVE,
  DEFAULT_OLLAMA_MAIN_MODEL,
  DEFAULT_OLLAMA_NUM_CTX,
  DEFAULT_OLLAMA_TIMEOUT_MS,
  isTestOrVitestRuntime,
  resolveDefaultPgliteDataDirRoot,
  resolveOllamaBaseUrl,
} from '@atelier/ai-harness';
import { parseOptionalBoolean } from '@atelier/contracts';

export const DEFAULT_RAG_DOCUMENTS_SNAPSHOT_REL_PATH =
  '.project-data/backups/rag-documents-snapshot.json' as const;

export const DEV_DEFAULT_INTERNAL_SERVICE_SECRET = 'Atelier_Internal_Svc_2026!';
export const DEV_DEFAULT_RAG_DB_PASSWORD = 'Atelier_Rag2026!';
export const DEV_DEFAULT_REDIS_PASSWORD = 'Atelier_Redis2026!';
const DEV_DEFAULT_MEILISEARCH_KEYS = new Set([
  'Atelier_Meili2026!',
  'Atelier_MeiliKey_2026!',
  'Atelier_Meilisearch_2026!',
  'masterKey',
]);
export const MIN_INTERNAL_SERVICE_SECRET_CHARS = 16;
export const MIN_PII_ENCRYPTION_KEY_BYTES = 32;

function resolveMcpRepoRoot(): string {
  let current = resolve(__dirname);
  for (let depth = 0; depth < 7; depth += 1) {
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(process.cwd());
}

export function resolveDefaultRagSnapshotPath(
  env: NodeJS.ProcessEnv = process.env,
  repoRootOverride?: string,
): string {
  const explicit = env.RAG_DOCUMENTS_SNAPSHOT_PATH?.trim();
  if (explicit) return resolve(explicit);
  const repoRoot = repoRootOverride ? resolve(repoRootOverride) : resolveMcpRepoRoot();
  if (isTestOrVitestRuntime(env)) {
    const isolatedRoot = resolveDefaultPgliteDataDirRoot({ env, repoRoot });
    return resolve(isolatedRoot, 'backups', 'rag-documents-snapshot.json');
  }
  return resolve(repoRoot, '.project-data', 'backups', 'rag-documents-snapshot.json');
}

export type CopilotReasoningProvider =
  | 'ollama_local'
  | 'cloud_openai_compatible'
  | 'cloud_gemini';

export interface McpCopilotConfig {
  serviceName: string;
  port: number;
  host: string;
  bffUrl: string;
  authServiceUrl?: string;
  allowUnsignedTestJwt?: boolean;
  aiTryonServiceUrl: string;
  ragVectorDatabaseUrl: string;
  redisUrl: string;
  meilisearchHost: string;
  meilisearchMasterKey: string;
  aiProvider: 'ollama';
  ollamaBaseUrl: string;
  ollamaMainModel: string;
  ollamaFastModel: string;
  copilotFastModel?: string;
  copilotReasoningModel?: string;
  copilotReasoningProvider?: CopilotReasoningProvider;
  copilotCloudReasoningApiKey?: string;
  copilotCloudReasoningBaseUrl?: string;
  ollamaEmbedModel: string;
  ollamaEmbedDim: number;
  ollamaNumCtx: number;
  ollamaKeepAlive: string;
  ollamaTimeoutMs: number;
  ollamaOfflineMode?: boolean;
  ollamaEmbedNumGpu?: number;
  ollamaChatNumPredict?: number;
  ollamaPrewarmOnStartup?: boolean;
  vtonProvider: 'mock' | 'fal';
  defaultSupplierId: string;
  semanticCacheTtlSeconds: number;
  internalServiceSecret: string;
  piiEncryptionSecret: string;
  chatStorageMasterKey?: string;
  chatIntegrityHmacSecret?: string;
  chatBlindIndexSecret?: string;
  chatCryptoKeyVersion?: number;
  chatCryptoLocalSecretsPath?: string;
  piiRetentionIntervalMs: number;
  maxReceiptClarificationTurns?: number;
  ragDataDirRoot?: string;
  ragDbName?: string;
  ragSnapshotPath?: string;
  ragRecoveryDirRoot?: string;
  autoSeedRagCorpus?: boolean;
}

// shortcut: inline .env loader because @atelier/db-client is not yet in @atelier/mcp-copilot dependencies; switch to loadRootEnv when added
function loadEnvFileIfPresent(): void {
  const candidates = [
    resolve(process.cwd(), '.env'),
    resolve(process.cwd(), '../../.env'),
    resolve(__dirname, '../../../.env'),
  ];
  for (const envPath of candidates) {
    if (!existsSync(envPath)) continue;
    try {
      for (const rawLine of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
        const line = rawLine.trim();
        const eqIdx = line.indexOf('=');
        if (!line || line.startsWith('#') || eqIdx <= 0) continue;
        const key = line.slice(0, eqIdx).trim();
        let value = line.slice(eqIdx + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }
        if (process.env[key] === undefined) process.env[key] = value;
      }
      break;
    } catch {
      // Ignore unreadable .env files
    }
  }
}

function readSecretFromEnvOrFile(
  env: NodeJS.ProcessEnv,
  valueEnvKey: string,
  fileEnvKey: string,
): string {
  const directValue = env[valueEnvKey]?.trim();
  if (directValue) return directValue;
  const secretFilePath = env[fileEnvKey]?.trim();
  if (!secretFilePath) return '';
  if (!existsSync(secretFilePath)) {
    throw new Error(
      `FATAL [mcp-copilot]: Secret file configured via ${fileEnvKey} does not exist: ${secretFilePath}`,
    );
  }
  return readFileSync(secretFilePath, 'utf8').trim();
}

function isProductionEnv(env: NodeJS.ProcessEnv): boolean {
  return (
    (env.NODE_ENV ?? '').trim().toLowerCase() === 'production' ||
    (env.APP_ENV ?? '').trim().toLowerCase() === 'production'
  );
}

function readPositiveNumber(raw: string | undefined, fallback: number, min = 1, max?: number): number {
  const n = raw !== undefined && raw.trim() !== '' ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || n < min) return fallback;
  return max !== undefined ? Math.min(max, n) : n;
}

function resolveInternalServiceSecret(env: NodeJS.ProcessEnv): string {
  const configured = readSecretFromEnvOrFile(env, 'INTERNAL_SERVICE_SECRET', 'INTERNAL_SERVICE_SECRET_FILE');
  if (!isProductionEnv(env)) return configured || DEV_DEFAULT_INTERNAL_SERVICE_SECRET;
  if (!configured) {
    throw new Error(
      'FATAL [mcp-copilot]: INTERNAL_SERVICE_SECRET (or INTERNAL_SERVICE_SECRET_FILE) must be explicitly configured in production (fail-closed).',
    );
  }
  if (configured.length < MIN_INTERNAL_SERVICE_SECRET_CHARS) {
    throw new Error(
      `FATAL [mcp-copilot]: INTERNAL_SERVICE_SECRET must be at least ${MIN_INTERNAL_SERVICE_SECRET_CHARS} characters in production (fail-closed).`,
    );
  }
  if (configured === DEV_DEFAULT_INTERNAL_SERVICE_SECRET) {
    throw new Error(
      'FATAL [mcp-copilot]: INTERNAL_SERVICE_SECRET must not use the dev default secret in production (fail-closed).',
    );
  }
  return configured;
}

function resolvePiiEncryptionSecret(env: NodeJS.ProcessEnv, internalServiceSecret: string): string {
  const configuredKey = readSecretFromEnvOrFile(env, 'CHAT_PII_ENCRYPTION_KEY', 'CHAT_PII_ENCRYPTION_KEY_FILE');
  if (!isProductionEnv(env)) {
    return configuredKey || internalServiceSecret || DEV_DEFAULT_INTERNAL_SERVICE_SECRET;
  }
  if (!configuredKey) {
    throw new Error(
      'FATAL [mcp-copilot]: CHAT_PII_ENCRYPTION_KEY (or CHAT_PII_ENCRYPTION_KEY_FILE) must be explicitly configured in production (fail-closed).',
    );
  }
  if (Buffer.byteLength(configuredKey, 'utf8') < MIN_PII_ENCRYPTION_KEY_BYTES) {
    throw new Error(
      `FATAL [mcp-copilot]: CHAT_PII_ENCRYPTION_KEY must be at least ${MIN_PII_ENCRYPTION_KEY_BYTES} UTF-8 bytes in production (fail-closed).`,
    );
  }
  if (configuredKey === internalServiceSecret || configuredKey === DEV_DEFAULT_INTERNAL_SERVICE_SECRET) {
    throw new Error(
      'FATAL [mcp-copilot]: CHAT_PII_ENCRYPTION_KEY must be independent from INTERNAL_SERVICE_SECRET and must not use the dev default secret in production (fail-closed).',
    );
  }
  return configuredKey;
}

export function loadConfig(envOverride?: NodeJS.ProcessEnv): McpCopilotConfig {
  if (!envOverride) loadEnvFileIfPresent();

  const env = envOverride ?? process.env;
  const internalServiceSecret = resolveInternalServiceSecret(env);
  const piiEncryptionSecret = resolvePiiEncryptionSecret(env, internalServiceSecret);
  const ragVectorDatabaseUrl = (env.RAG_VECTOR_DATABASE_URL ?? '').trim();
  const redisUrl = (env.REDIS_URL ?? 'redis://:Atelier_Redis2026!@127.0.0.1:6379').trim();
  const meilisearchMasterKey = readSecretFromEnvOrFile(
    env,
    'MEILISEARCH_MASTER_KEY',
    'MEILISEARCH_MASTER_KEY_FILE',
  );

  if (isProductionEnv(env)) {
    const violations: string[] = [];
    if (!ragVectorDatabaseUrl || ragVectorDatabaseUrl.includes(DEV_DEFAULT_RAG_DB_PASSWORD)) {
      violations.push('RAG_VECTOR_DATABASE_URL');
    }
    if (!env.REDIS_URL?.trim() || redisUrl.includes(DEV_DEFAULT_REDIS_PASSWORD)) {
      violations.push('REDIS_URL');
    }
    if (
      !meilisearchMasterKey ||
      meilisearchMasterKey.length < 16 ||
      DEV_DEFAULT_MEILISEARCH_KEYS.has(meilisearchMasterKey)
    ) {
      violations.push('MEILISEARCH_MASTER_KEY');
    }
    if (violations.length > 0) {
      throw new Error(
        `FATAL [mcp-copilot]: Missing or insecure dev-default production secret(s): ${violations.join(', ')} (fail-closed).`,
      );
    }
  }

  const authPort = readPositiveNumber(env.AUTH_CUSTOMER_PORT, 4001);
  const rawReasoningProvider = (env.COPILOT_REASONING_PROVIDER ?? 'ollama_local').trim().toLowerCase();
  const copilotReasoningProvider: CopilotReasoningProvider =
    rawReasoningProvider === 'cloud_openai_compatible' || rawReasoningProvider === 'cloud_gemini'
      ? rawReasoningProvider
      : 'ollama_local';
  const rawKeyVersion = Number.parseInt((env.CHAT_CRYPTO_KEY_VERSION ?? '1').trim(), 10);

  return {
    serviceName: 'mcp-copilot',
    port: readPositiveNumber(env.MCP_COPILOT_PORT, 4010),
    host: env.MCP_COPILOT_HOST?.trim() || '127.0.0.1',
    bffUrl: (env.BFF_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, ''),
    authServiceUrl:
      env.AUTH_SERVICE_URL?.trim().replace(/\/+$/, '') ||
      (!isTestOrVitestRuntime(env) ? `http://127.0.0.1:${authPort}` : undefined),
    aiTryonServiceUrl: (env.AI_TRYON_SERVICE_URL ?? 'http://127.0.0.1:4009').replace(/\/+$/, ''),
    ragVectorDatabaseUrl,
    redisUrl,
    meilisearchHost: (env.MEILISEARCH_HOST ?? 'http://127.0.0.1:7700').replace(/\/+$/, ''),
    meilisearchMasterKey,
    aiProvider: 'ollama',
    ollamaBaseUrl: resolveOllamaBaseUrl(env.OLLAMA_BASE_URL),
    ollamaMainModel: (env.OLLAMA_MAIN_MODEL ?? DEFAULT_OLLAMA_MAIN_MODEL).trim(),
    ollamaFastModel: (env.OLLAMA_FAST_MODEL ?? DEFAULT_OLLAMA_FAST_MODEL).trim(),
    copilotFastModel:
      env.COPILOT_FAST_MODEL?.trim() ||
      env.OLLAMA_CHAT_MODEL?.trim() ||
      env.OLLAMA_MAIN_MODEL?.trim() ||
      DEFAULT_OLLAMA_MAIN_MODEL,
    copilotReasoningModel: (env.COPILOT_REASONING_MODEL ?? '').trim(),
    copilotReasoningProvider,
    copilotCloudReasoningApiKey: (env.COPILOT_CLOUD_REASONING_API_KEY ?? '').trim(),
    copilotCloudReasoningBaseUrl: (env.COPILOT_CLOUD_REASONING_BASE_URL ?? '').trim().replace(/\/+$/, ''),
    ollamaEmbedModel: (env.OLLAMA_EMBED_MODEL ?? DEFAULT_OLLAMA_EMBED_MODEL).trim(),
    ollamaEmbedDim: readPositiveNumber(env.OLLAMA_EMBED_DIM, DEFAULT_OLLAMA_EMBED_DIM),
    ollamaNumCtx: readPositiveNumber(env.OLLAMA_NUM_CTX, DEFAULT_OLLAMA_NUM_CTX),
    ollamaKeepAlive: (env.OLLAMA_KEEP_ALIVE ?? DEFAULT_OLLAMA_KEEP_ALIVE).trim(),
    ollamaTimeoutMs: readPositiveNumber(env.OLLAMA_TIMEOUT_MS, DEFAULT_OLLAMA_TIMEOUT_MS),
    ollamaEmbedNumGpu: Math.trunc(readPositiveNumber(env.OLLAMA_EMBED_NUM_GPU, DEFAULT_OLLAMA_EMBED_NUM_GPU, 0)),
    ollamaChatNumPredict: Math.trunc(readPositiveNumber(env.OLLAMA_CHAT_NUM_PREDICT, DEFAULT_OLLAMA_CHAT_NUM_PREDICT, 1, 4096)),
    ollamaPrewarmOnStartup: parseOptionalBoolean(env.OLLAMA_PREWARM_ON_STARTUP, true),
    vtonProvider: (env.VTON_PROVIDER ?? 'mock').toLowerCase() === 'fal' ? 'fal' : 'mock',
    defaultSupplierId: (env.SUPPLIER_A_ID ?? '11111111-1111-4111-8111-111111111101').trim(),
    semanticCacheTtlSeconds: 300,
    internalServiceSecret,
    piiEncryptionSecret,
    chatStorageMasterKey:
      readSecretFromEnvOrFile(env, 'CHAT_STORAGE_MASTER_KEY', 'CHAT_STORAGE_MASTER_KEY_FILE') || undefined,
    chatIntegrityHmacSecret:
      readSecretFromEnvOrFile(env, 'CHAT_INTEGRITY_HMAC_SECRET', 'CHAT_INTEGRITY_HMAC_SECRET_FILE') || undefined,
    chatBlindIndexSecret:
      readSecretFromEnvOrFile(env, 'CHAT_BLIND_INDEX_SECRET', 'CHAT_BLIND_INDEX_SECRET_FILE') || undefined,
    chatCryptoKeyVersion: Number.isInteger(rawKeyVersion) && rawKeyVersion >= 1 ? rawKeyVersion : 1,
    chatCryptoLocalSecretsPath: env.CHAT_CRYPTO_LOCAL_SECRETS_PATH?.trim() || undefined,
    piiRetentionIntervalMs: readPositiveNumber(env.CHAT_PII_RETENTION_INTERVAL_MS, 21_600_000, 0),
    maxReceiptClarificationTurns: Math.floor(readPositiveNumber(env.MAX_RECEIPT_CLARIFICATION_TURNS, 3, 1, 10)),
    ragDataDirRoot: env.RAG_PGLITE_DATA_DIR?.trim() || undefined,
    ragDbName: env.RAG_DB_NAME?.trim() || undefined,
    ragSnapshotPath: resolveDefaultRagSnapshotPath(env),
    ragRecoveryDirRoot: env.RAG_PGDATA_RECOVERY_DIR?.trim() || undefined,
    autoSeedRagCorpus:
      env.RAG_AUTO_SEED_ON_STARTUP !== undefined
        ? parseOptionalBoolean(env.RAG_AUTO_SEED_ON_STARTUP, true)
        : undefined,
  };
}

/**
 * Resolves the 3 purpose-separated 32-byte keys (`CHAT_STORAGE_MASTER_KEY`,
 * `CHAT_INTEGRITY_HMAC_SECRET`, `CHAT_BLIND_INDEX_SECRET`) via `@atelier/ai-harness`.
 */
export function createChatCryptoEngineFromConfig(
  config: Pick<
    McpCopilotConfig,
    | 'chatStorageMasterKey'
    | 'chatIntegrityHmacSecret'
    | 'chatBlindIndexSecret'
    | 'chatCryptoKeyVersion'
    | 'chatCryptoLocalSecretsPath'
  >,
  env: NodeJS.ProcessEnv = process.env,
): ChatCryptoEngine {
  return new ChatCryptoEngine({
    env,
    strictProduction: true,
    activeKeyVersion: config.chatCryptoKeyVersion ?? 1,
    storageMasterKey: config.chatStorageMasterKey || undefined,
    integrityHmacSecret: config.chatIntegrityHmacSecret || undefined,
    blindIndexSecret: config.chatBlindIndexSecret || undefined,
    localSecretsPath: config.chatCryptoLocalSecretsPath || undefined,
  });
}

export function parseSafeConnectionTarget(
  urlString: string,
): { host: string; port: number; database?: string; password?: string } | null {
  if (!urlString) return null;
  try {
    const parsed = new URL(urlString);
    const defaultPort =
      parsed.protocol === 'https:'
        ? 443
        : parsed.protocol === 'http:'
          ? 80
          : parsed.protocol === 'redis:' || parsed.protocol === 'rediss:'
            ? 6379
            : 5432;
    return {
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : defaultPort,
      database: parsed.pathname.replace(/^\//, '') || undefined,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    };
  } catch {
    return null;
  }
}

export function probeTcpConnectivity(
  host: string,
  port: number,
  timeoutMs = 300,
): Promise<{ reachable: boolean; latencyMs: number }> {
  const startedAt = Date.now();
  return new Promise((resolvePromise) => {
    const socket = new Socket();
    let settled = false;
    const finish = (reachable: boolean): void => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolvePromise({ reachable, latencyMs: Date.now() - startedAt });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}
