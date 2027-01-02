import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ChatIntegrityChainReason,
  foldVietnamese,
  type ChatSessionIntegrityAuditDto,
} from '@atelier/contracts';

// ============================================================================
// TryVibe Chat Storage Encryption, Integrity Hash Chain & Blind Index Engine
// 100% pure Node.js `node:crypto` — ZERO native dependencies, ZERO GPU VRAM.
// ============================================================================

export const CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI =
  '[Nội dung hội thoại đã được hủy khóa bảo mật PII]' as const;
export const CHAT_ENCRYPTED_PREVIEW_PLACEHOLDER_VI = '[Đã mã hóa AES-256]' as const;
export const CHAT_PAYLOAD_ENC_PREFIX = 'enc:v1:' as const;
export const CHAT_INTEGRITY_GENESIS_HASH = 'GENESIS' as const;
export const CHAT_BLIND_INDEX_TOKEN_PREFIX = 'bi:v1:' as const;
export const DEFAULT_CHAT_CRYPTO_LOCAL_SECRETS_REL_PATH =
  '.project-data/secrets/chat-crypto.local.json' as const;

export const CHAT_CRYPTO_ENV_KEYS = {
  STORAGE_MASTER_KEY: 'CHAT_STORAGE_MASTER_KEY',
  INTEGRITY_HMAC_SECRET: 'CHAT_INTEGRITY_HMAC_SECRET',
  BLIND_INDEX_SECRET: 'CHAT_BLIND_INDEX_SECRET',
  KEY_VERSION: 'CHAT_CRYPTO_KEY_VERSION',
  LOCAL_SECRETS_PATH: 'CHAT_CRYPTO_LOCAL_SECRETS_PATH',
} as const;

const KEY_LENGTH_BYTES = 32;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_AUTH_TAG_BYTES = 16;
const BLIND_INDEX_HASH_HEX_LEN = 32;
const DEFAULT_BLIND_INDEX_MAX_TOKENS = 64;
const DEFAULT_QUERY_BLIND_MAX_TOKENS = 16;
const DEFAULT_SESSION_BLIND_MAX_HASHES = 160;

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const HEX_SALT_RE = /^[0-9a-fA-F]{32,128}$/;
const HEX_IV_RE = /^[0-9a-fA-F]{24}$/;
const HEX_TAG_RE = /^[0-9a-fA-F]{32}$/;
const BASE64_32B_RE = /^[A-Za-z0-9+/_-]{43,44}=?$/;
const BASE64_GENERAL_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const VERSIONED_MASTER_KEY_ENV_RE = /^CHAT_STORAGE_MASTER_KEY_V(\d+)(?:_FILE)?$/;

// Minimal trivial connector stop-words (unaccented lowercase) so meaningful fashion/support
// words (áo, sơ, mi, lụa, hoàn, tiền, đổi, trả, size, đơn, không, chưa, bị, lỗi...) stay searchable.
const BLIND_INDEX_STOP_WORDS = new Set<string>([
  'va',
  'la',
  'co',
  'da',
  'cua',
  'voi',
  'cho',
  'thi',
  'ma',
  'cac',
  'mot',
  'nhung',
  'nay',
  'kia',
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
]);

// Redacted PII placeholders inserted by Layer-6 guardrails; stripped prior to blind indexing
// so searching "email" or "phone" never falsely matches redacted tokens.
const REDACTED_PLACEHOLDER_RE = /\[REDACTED_[A-Z0-9_]+\]/g;

// Explicit tel4:<4digits> blind token
const TEL4_EXPLICIT_RE = /(?<![\p{L}\p{N}])tel4:(\d{4})(?![\p{L}\p{N}])/giu;

// Emails
const EMAIL_RE = /(?<![\p{L}\p{N}._%+-])([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?![\p{L}\p{N}])/gu;

// Business codes: SF-..., ADM-..., CHT-..., ORD-..., ORD-EX-..., BL-..., TX-..., RMA-..., SKU-..., VCH-..., PO-..., GRN-..., INV-..., PAY-...
// Either separated by `-`/`_` OR compact without separator when followed by >=2 digits (prevents matching English words like "order", "black", "polo", "admin").
const KNOWN_BUSINESS_CODE_RE =
  /(?<![\p{L}\p{N}])#?((?:SF|ADM|CHT|ORD(?:-?EX)?|BL|TX|RMA|SKU|VCH|PO|GRN|INV|PAY)(?:[-_][A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*|(?=[A-Za-z0-9]*\d[A-Za-z0-9]*\d)[A-Za-z0-9]{3,}))(?![\p{L}\p{N}])/giu;

// Vietnam e-invoice serial/number (e.g. 1C26TTR00001234, 1C26TAA000123)
const EINVOICE_CODE_RE = /(?<![\p{L}\p{N}])(\d[A-Za-z]\d{2}T[A-Za-z0-9]{4,20})(?![\p{L}\p{N}])/giu;

// Bank transaction references (e.g. FT261217000999, VCB123456789)
const BANK_TX_REF_RE =
  /(?<![\p{L}\p{N}])((?:FT|MB|VCB|TCB|ACB|TPB|VPB|BIDV)\d{6,20})(?![\p{L}\p{N}])/giu;

// Generic hyphenated alphanumeric code containing at least one digit (e.g. TRY-2026-01, TVB-9988)
const GENERIC_HYPHEN_CODE_RE =
  /(?<![\p{L}\p{N}])#?([A-Za-z]{2,6}[-_](?=[A-Za-z0-9_-]*\d)[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*)(?![\p{L}\p{N}])/gu;

// Vietnamese mobile & landline phone numbers: 0xxxxxxxxx, +84xxxxxxxxx, 84xxxxxxxxx, 02xxxxxxxxx
const VN_PHONE_RE =
  /(?<![\p{L}\p{N}])((?:\+?84|0)[\s.-]?(?:[35789]\d(?:[\s.-]?\d){7}|2\d(?:[\s.-]?\d){8}))(?![\p{L}\p{N}])/gu;

// Unicode word extractor (letters & digits)
const UNICODE_WORD_RE = /[\p{L}\p{N}]+/gu;

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

export type ChatCryptoKeySource =
  | 'env'
  | 'local-file'
  | 'vitest-deterministic'
  | 'explicit';

export interface ResolveChatCryptoKeyringOptions {
  env?: Record<string, string | undefined>;
  strictProduction?: boolean;
  localSecretsPath?: string;
  activeKeyVersion?: number;
  storageMasterKey?: string | Buffer;
  integrityHmacSecret?: string | Buffer;
  blindIndexSecret?: string | Buffer;
  masterKeysByVersion?: Record<number, string | Buffer>;
}

export interface ChatCryptoKeyring {
  activeKeyVersion: number;
  masterKey: Buffer;
  masterKeysByVersion: Readonly<Record<number, Buffer>>;
  integrityHmacSecret: Buffer;
  blindIndexSecret: Buffer;
  source: ChatCryptoKeySource;
  localSecretsPath?: string;
}

export interface ChatPayloadAadContext {
  sessionId: string;
  targetType: string;
  recordId: string;
  senderRole: string;
  visibility: string;
}

export interface EncryptChatPayloadInput {
  plaintext: string;
  dek: Buffer;
  aadContext: ChatPayloadAadContext | Buffer;
}

export type ChatDecryptErrorCode =
  | 'CRYPTO_SHREDDED'
  | 'DECRYPTION_AUTH_FAILED'
  | 'INVALID_FORMAT';

export interface DecryptChatPayloadInput {
  ciphertext: string | null | undefined;
  dek: Buffer | null | undefined;
  aadContext: ChatPayloadAadContext | Buffer;
  cryptoShredded?: boolean;
}

export interface DecryptChatPayloadResult {
  ok: boolean;
  plaintext: string;
  error?: ChatDecryptErrorCode;
}

export interface ComputeMessageIntegrityHashInput {
  integritySecret: Buffer;
  sessionId: string;
  messageId: string;
  prevIntegrityHash: string;
  senderRole: string;
  visibility: string;
  createdAtIso: string | Date;
  plaintext: string;
  attachmentsDigest?: string;
  attachments?: unknown;
}

export interface VerifiableChatChainMessage {
  id: string;
  seqNo: number;
  senderRole: string;
  visibility: string;
  createdAt: string | Date;
  encryptionVersion?: number | null;
  contentEnc?: string | null;
  contentPlaintext?: string | null;
  prevIntegrityHash?: string | null;
  integrityHash?: string | null;
  attachmentsDigest?: string;
  attachments?: unknown;
  aadTargetType?: string;
}

export interface VerifySessionIntegrityChainInput {
  sessionId: string;
  sessionCode?: string | null;
  encryptionVersion: number;
  sessionKeySalt: string | null | undefined;
  cryptoShredded?: boolean;
  cryptoShreddedAt?: string | Date | null;
  keyVersion?: number;
  masterKey?: Buffer | null;
  integritySecret: Buffer;
  messages: readonly VerifiableChatChainMessage[];
  checkedAt?: string | Date;
}

interface LocalDevSecretsFilePayload {
  version: number;
  CHAT_CRYPTO_KEY_VERSION: number;
  CHAT_STORAGE_MASTER_KEY: string;
  CHAT_INTEGRITY_HMAC_SECRET: string;
  CHAT_BLIND_INDEX_SECRET: string;
  createdAt: string;
}

// ----------------------------------------------------------------------------
// 1. Key Parsing, Secret Loading & Keyring Resolution
// ----------------------------------------------------------------------------

function hkdfDerive32(ikm: Buffer, salt: string, info: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      ikm,
      Buffer.from(salt, 'utf8'),
      Buffer.from(info, 'utf8'),
      KEY_LENGTH_BYTES,
    ),
  );
}

/**
 * Normalizes a 32-byte key from:
 * - 64-character hex string
 * - base64 / base64url encoding exactly 32 bytes
 * - >= 32 UTF-8 bytes (deterministically normalized to 32 bytes via HKDF-SHA256)
 * - raw Buffer (>= 32 bytes)
 */
export function normalizeChatCryptoKeyMaterial(
  raw: string | Buffer,
  purpose: string,
  envName: string,
): Buffer {
  if (Buffer.isBuffer(raw)) {
    if (raw.length === KEY_LENGTH_BYTES) {
      return Buffer.from(raw);
    }
    if (raw.length > KEY_LENGTH_BYTES) {
      return hkdfDerive32(raw, 'tryvibe:chat:key-norm:v1', `purpose:${purpose}`);
    }
    throw new Error(
      `[ChatCrypto] Invalid ${envName}: Buffer must be at least ${KEY_LENGTH_BYTES} bytes (received ${raw.length} bytes).`,
    );
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`[ChatCrypto] Invalid ${envName}: secret value cannot be empty.`);
  }

  // 1) Exact 64-character hexadecimal string -> 32 raw bytes
  if (HEX_64_RE.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  // 2) Strict base64 / base64url encoding exactly 32 bytes
  if (BASE64_32B_RE.test(trimmed)) {
    const standardB64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const padRemainder = standardB64.length % 4;
    const padded = padRemainder === 0 ? standardB64 : standardB64 + '='.repeat(4 - padRemainder);
    const decoded = Buffer.from(padded, 'base64');
    if (
      decoded.length === KEY_LENGTH_BYTES &&
      decoded.toString('base64').replace(/=+$/, '') === padded.replace(/=+$/, '')
    ) {
      return decoded;
    }
  }

  // 3) Arbitrary UTF-8 passphrase >= 32 bytes -> HKDF-SHA256 normalization to 32 bytes
  const utf8Buf = Buffer.from(trimmed, 'utf8');
  if (utf8Buf.length >= KEY_LENGTH_BYTES) {
    return hkdfDerive32(utf8Buf, 'tryvibe:chat:key-norm:v1', `purpose:${purpose}`);
  }

  throw new Error(
    `[ChatCrypto] Invalid ${envName}: key must be 64-char hex, base64 encoding 32 bytes, or >= ${KEY_LENGTH_BYTES} UTF-8 bytes.`,
  );
}

function readEnvOrSecretFile(
  env: Record<string, string | undefined>,
  envName: string,
): string | undefined {
  const direct = env[envName]?.trim();
  if (direct) {
    return direct;
  }

  const fileEnvName = `${envName}_FILE`;
  const secretFilePath = env[fileEnvName]?.trim();
  if (!secretFilePath) {
    return undefined;
  }

  let content: string;
  try {
    content = fs.readFileSync(secretFilePath, 'utf8').trim();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `[ChatCrypto] Failed to read secret file ${fileEnvName} ("${secretFilePath}"): ${message}`,
    );
  }

  if (!content) {
    throw new Error(
      `[ChatCrypto] Secret file ${fileEnvName} ("${secretFilePath}") is empty.`,
    );
  }

  return content;
}

function parseKeyVersion(raw: number | string | undefined): number {
  if (raw === undefined || raw === '') {
    return 1;
  }
  const parsed = typeof raw === 'number' ? raw : Number.parseInt(String(raw).trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(
      `[ChatCrypto] Invalid ${CHAT_CRYPTO_ENV_KEYS.KEY_VERSION}: expected positive integer >= 1, received "${String(raw)}".`,
    );
  }
  return parsed;
}

function findWorkspaceRoot(startDir: string): string {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    if (
      fs.existsSync(path.join(current, 'pnpm-workspace.yaml')) ||
      fs.existsSync(path.join(current, '.git'))
    ) {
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

function resolveDefaultLocalSecretsPath(
  env: Record<string, string | undefined>,
  explicitPath?: string,
): string {
  if (explicitPath?.trim()) {
    return path.resolve(explicitPath.trim());
  }
  const envPath = env[CHAT_CRYPTO_ENV_KEYS.LOCAL_SECRETS_PATH]?.trim();
  if (envPath) {
    return path.resolve(envPath);
  }
  return path.join(findWorkspaceRoot(process.cwd()), DEFAULT_CHAT_CRYPTO_LOCAL_SECRETS_REL_PATH);
}

function tryReadLocalDevSecretsFile(
  filePath: string,
): Partial<Record<'master' | 'integrity' | 'blind', string>> | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  let parsed: unknown;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `[ChatCrypto] Failed to parse local dev secrets file "${filePath}": ${message}`,
    );
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(
      `[ChatCrypto] Invalid local dev secrets file "${filePath}": expected JSON object.`,
    );
  }
  const rec = parsed as Record<string, unknown>;
  const master =
    typeof rec.CHAT_STORAGE_MASTER_KEY === 'string'
      ? rec.CHAT_STORAGE_MASTER_KEY.trim()
      : typeof rec.storageMasterKey === 'string'
        ? rec.storageMasterKey.trim()
        : undefined;
  const integrity =
    typeof rec.CHAT_INTEGRITY_HMAC_SECRET === 'string'
      ? rec.CHAT_INTEGRITY_HMAC_SECRET.trim()
      : typeof rec.integrityHmacSecret === 'string'
        ? rec.integrityHmacSecret.trim()
        : undefined;
  const blind =
    typeof rec.CHAT_BLIND_INDEX_SECRET === 'string'
      ? rec.CHAT_BLIND_INDEX_SECRET.trim()
      : typeof rec.blindIndexSecret === 'string'
        ? rec.blindIndexSecret.trim()
        : undefined;

  return { master, integrity, blind };
}

function loadOrCreateLocalDevSecrets(
  filePath: string,
  activeKeyVersion: number,
): { masterHex: string; integrityHex: string; blindHex: string } {
  const existing = tryReadLocalDevSecretsFile(filePath);
  if (existing?.master && existing.integrity && existing.blind) {
    return {
      masterHex: existing.master,
      integrityHex: existing.integrity,
      blindHex: existing.blind,
    };
  }

  const payload: LocalDevSecretsFilePayload = {
    version: 1,
    CHAT_CRYPTO_KEY_VERSION: activeKeyVersion,
    CHAT_STORAGE_MASTER_KEY:
      existing?.master || crypto.randomBytes(KEY_LENGTH_BYTES).toString('hex'),
    CHAT_INTEGRITY_HMAC_SECRET:
      existing?.integrity || crypto.randomBytes(KEY_LENGTH_BYTES).toString('hex'),
    CHAT_BLIND_INDEX_SECRET:
      existing?.blind || crypto.randomBytes(KEY_LENGTH_BYTES).toString('hex'),
    createdAt: new Date().toISOString(),
  };

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });

  try {
    fs.renameSync(tmpFile, filePath);
  } catch (err) {
    // Handle concurrent first-boot race on Windows/POSIX: if another process created
    // a valid secrets file in the meantime, adopt it cleanly and remove our temp file.
    try {
      if (fs.existsSync(tmpFile)) {
        fs.unlinkSync(tmpFile);
      }
    } catch {
      // ignore temp cleanup failure
    }
    const raced = tryReadLocalDevSecretsFile(filePath);
    if (raced?.master && raced.integrity && raced.blind) {
      return {
        masterHex: raced.master,
        integrityHex: raced.integrity,
        blindHex: raced.blind,
      };
    }
    throw err;
  }

  return {
    masterHex: payload.CHAT_STORAGE_MASTER_KEY,
    integrityHex: payload.CHAT_INTEGRITY_HMAC_SECRET,
    blindHex: payload.CHAT_BLIND_INDEX_SECRET,
  };
}

function deriveVitestDeterministicKey(
  env: Record<string, string | undefined>,
  purpose: 'storage-master' | 'integrity-hmac' | 'blind-index',
): Buffer {
  const workerSeed =
    env.VITEST_WORKER_ID?.trim() ||
    env.VITEST_POOL_ID?.trim() ||
    'default';
  const ikm = Buffer.from(`tryvibe:vitest:chat-crypto:v1:${workerSeed}`, 'utf8');
  return hkdfDerive32(ikm, 'tryvibe:vitest:salt:v1', `purpose:${purpose}`);
}

/**
 * Resolves the 3 purpose-separated 32-byte keys required for TryVibe chat storage
 * encryption, tamper-evident integrity hash chaining, and searchable blind indexing.
 *
 * Startup policy:
 * - Production (`NODE_ENV=production` or `APP_ENV=production`, `strictProduction !== false`):
 *   FAIL-CLOSED — throws if any of the 3 required keys is missing.
 * - Non-production in Vitest (`VITEST=true` / `VITEST_WORKER_ID` / `NODE_ENV=test`):
 *   Deterministic isolated 32-byte keys per test worker (overridable via `env` / options).
 * - Non-production local dev (`/run`):
 *   Reads or atomically generates `.project-data/secrets/chat-crypto.local.json`
 *   (gitignored) so local dev chat sessions remain decryptable across restarts.
 */
export function resolveChatCryptoKeyring(
  options: ResolveChatCryptoKeyringOptions = {},
): ChatCryptoKeyring {
  const env = options.env ?? process.env;
  const activeKeyVersion = parseKeyVersion(
    options.activeKeyVersion ?? env[CHAT_CRYPTO_ENV_KEYS.KEY_VERSION],
  );
  const isProduction = env.NODE_ENV === 'production' || env.APP_ENV === 'production';
  const isVitest =
    env.VITEST === 'true' ||
    Boolean(env.VITEST_WORKER_ID) ||
    env.NODE_ENV === 'test';
  const strictProduction = options.strictProduction !== false;

  const masterKeysByVersion: Record<number, Buffer> = {};
  const seenVersionNumbers = new Set<number>();
  for (const key of Object.keys(env)) {
    const match = VERSIONED_MASTER_KEY_ENV_RE.exec(key);
    if (match) {
      const ver = Number.parseInt(match[1], 10);
      if (Number.isInteger(ver) && ver >= 1) {
        seenVersionNumbers.add(ver);
      }
    }
  }
  for (const ver of seenVersionNumbers) {
    const envVarName = `${CHAT_CRYPTO_ENV_KEYS.STORAGE_MASTER_KEY}_V${ver}`;
    const rawVal = readEnvOrSecretFile(env, envVarName);
    if (rawVal) {
      masterKeysByVersion[ver] = normalizeChatCryptoKeyMaterial(
        rawVal,
        `storage-master-v${ver}`,
        envVarName,
      );
    }
  }

  if (options.masterKeysByVersion) {
    for (const [verStr, rawVal] of Object.entries(options.masterKeysByVersion)) {
      const ver = Number.parseInt(verStr, 10);
      if (!Number.isInteger(ver) || ver < 1) {
        throw new Error(
          `[ChatCrypto] Invalid masterKeysByVersion entry "${verStr}": version must be integer >= 1.`,
        );
      }
      masterKeysByVersion[ver] = normalizeChatCryptoKeyMaterial(
        rawVal,
        `storage-master-v${ver}`,
        `${CHAT_CRYPTO_ENV_KEYS.STORAGE_MASTER_KEY}_V${ver}`,
      );
    }
  }

  let masterKey: Buffer | undefined;
  let hasExplicit = Boolean(
    options.storageMasterKey ||
      options.integrityHmacSecret ||
      options.blindIndexSecret ||
      (options.masterKeysByVersion && Object.keys(options.masterKeysByVersion).length > 0),
  );

  if (options.storageMasterKey !== undefined) {
    masterKey = normalizeChatCryptoKeyMaterial(
      options.storageMasterKey,
      'storage-master',
      CHAT_CRYPTO_ENV_KEYS.STORAGE_MASTER_KEY,
    );
  } else if (masterKeysByVersion[activeKeyVersion]) {
    masterKey = masterKeysByVersion[activeKeyVersion];
  } else {
    const rawMaster = readEnvOrSecretFile(env, CHAT_CRYPTO_ENV_KEYS.STORAGE_MASTER_KEY);
    if (rawMaster) {
      masterKey = normalizeChatCryptoKeyMaterial(
        rawMaster,
        'storage-master',
        CHAT_CRYPTO_ENV_KEYS.STORAGE_MASTER_KEY,
      );
    }
  }

  let integrityHmacSecret: Buffer | undefined;
  if (options.integrityHmacSecret !== undefined) {
    integrityHmacSecret = normalizeChatCryptoKeyMaterial(
      options.integrityHmacSecret,
      'integrity-hmac',
      CHAT_CRYPTO_ENV_KEYS.INTEGRITY_HMAC_SECRET,
    );
  } else {
    const rawIntegrity = readEnvOrSecretFile(env, CHAT_CRYPTO_ENV_KEYS.INTEGRITY_HMAC_SECRET);
    if (rawIntegrity) {
      integrityHmacSecret = normalizeChatCryptoKeyMaterial(
        rawIntegrity,
        'integrity-hmac',
        CHAT_CRYPTO_ENV_KEYS.INTEGRITY_HMAC_SECRET,
      );
    }
  }

  let blindIndexSecret: Buffer | undefined;
  if (options.blindIndexSecret !== undefined) {
    blindIndexSecret = normalizeChatCryptoKeyMaterial(
      options.blindIndexSecret,
      'blind-index',
      CHAT_CRYPTO_ENV_KEYS.BLIND_INDEX_SECRET,
    );
  } else {
    const rawBlind = readEnvOrSecretFile(env, CHAT_CRYPTO_ENV_KEYS.BLIND_INDEX_SECRET);
    if (rawBlind) {
      blindIndexSecret = normalizeChatCryptoKeyMaterial(
        rawBlind,
        'blind-index',
        CHAT_CRYPTO_ENV_KEYS.BLIND_INDEX_SECRET,
      );
    }
  }

  const missingEnvVars: string[] = [];
  if (!masterKey) {
    missingEnvVars.push(
      activeKeyVersion > 1
        ? `${CHAT_CRYPTO_ENV_KEYS.STORAGE_MASTER_KEY}_V${activeKeyVersion} (or ${CHAT_CRYPTO_ENV_KEYS.STORAGE_MASTER_KEY})`
        : CHAT_CRYPTO_ENV_KEYS.STORAGE_MASTER_KEY,
    );
  }
  if (!integrityHmacSecret) missingEnvVars.push(CHAT_CRYPTO_ENV_KEYS.INTEGRITY_HMAC_SECRET);
  if (!blindIndexSecret) missingEnvVars.push(CHAT_CRYPTO_ENV_KEYS.BLIND_INDEX_SECRET);

  if (missingEnvVars.length === 0 && masterKey && integrityHmacSecret && blindIndexSecret) {
    masterKeysByVersion[activeKeyVersion] = masterKey;
    return {
      activeKeyVersion,
      masterKey,
      masterKeysByVersion: Object.freeze({ ...masterKeysByVersion }),
      integrityHmacSecret,
      blindIndexSecret,
      source: hasExplicit ? 'explicit' : 'env',
    };
  }

  if (isProduction && strictProduction) {
    throw new Error(
      `[ChatCrypto] Fail-closed production startup error: missing required chat encryption key(s): ${missingEnvVars.join(', ')}. Configure 32-byte hex/base64/UTF-8 secrets via environment variables or *_FILE Vault/Docker secrets.`,
    );
  }

  if (isVitest) {
    const resolvedMaster = masterKey ?? deriveVitestDeterministicKey(env, 'storage-master');
    const resolvedIntegrity =
      integrityHmacSecret ?? deriveVitestDeterministicKey(env, 'integrity-hmac');
    const resolvedBlind =
      blindIndexSecret ?? deriveVitestDeterministicKey(env, 'blind-index');
    masterKeysByVersion[activeKeyVersion] = resolvedMaster;
    return {
      activeKeyVersion,
      masterKey: resolvedMaster,
      masterKeysByVersion: Object.freeze({ ...masterKeysByVersion }),
      integrityHmacSecret: resolvedIntegrity,
      blindIndexSecret: resolvedBlind,
      source: 'vitest-deterministic',
    };
  }

  // Local dev bootstrap: persist reusable keys under `.project-data/secrets/chat-crypto.local.json`
  const localSecretsPath = resolveDefaultLocalSecretsPath(env, options.localSecretsPath);
  const localKeys = loadOrCreateLocalDevSecrets(localSecretsPath, activeKeyVersion);

  const resolvedMaster =
    masterKey ??
    normalizeChatCryptoKeyMaterial(
      localKeys.masterHex,
      'storage-master',
      CHAT_CRYPTO_ENV_KEYS.STORAGE_MASTER_KEY,
    );
  const resolvedIntegrity =
    integrityHmacSecret ??
    normalizeChatCryptoKeyMaterial(
      localKeys.integrityHex,
      'integrity-hmac',
      CHAT_CRYPTO_ENV_KEYS.INTEGRITY_HMAC_SECRET,
    );
  const resolvedBlind =
    blindIndexSecret ??
    normalizeChatCryptoKeyMaterial(
      localKeys.blindHex,
      'blind-index',
      CHAT_CRYPTO_ENV_KEYS.BLIND_INDEX_SECRET,
    );

  masterKeysByVersion[activeKeyVersion] = resolvedMaster;
  hasExplicit = false;

  return {
    activeKeyVersion,
    masterKey: resolvedMaster,
    masterKeysByVersion: Object.freeze({ ...masterKeysByVersion }),
    integrityHmacSecret: resolvedIntegrity,
    blindIndexSecret: resolvedBlind,
    source: 'local-file',
    localSecretsPath,
  };
}

// ----------------------------------------------------------------------------
// 2. Per-Session HKDF-SHA256 DEK Derivation & AES-256-GCM Payload Encryption
// ----------------------------------------------------------------------------

export function generateSessionKeySalt(): string {
  return crypto.randomBytes(KEY_LENGTH_BYTES).toString('hex');
}

export function deriveSessionDek(
  masterKey: Buffer,
  sessionKeySalt: string,
  keyVersion = 1,
): Buffer {
  if (!Buffer.isBuffer(masterKey) || masterKey.length < 16) {
    throw new Error('[ChatCrypto] deriveSessionDek requires a valid masterKey Buffer.');
  }
  const trimmedSalt = typeof sessionKeySalt === 'string' ? sessionKeySalt.trim() : '';
  if (!HEX_SALT_RE.test(trimmedSalt) || trimmedSalt.length % 2 !== 0) {
    throw new Error(
      '[ChatCrypto] deriveSessionDek requires a valid hex sessionKeySalt (32..128 hex chars).',
    );
  }
  const normalizedVersion = parseKeyVersion(keyVersion);
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      masterKey,
      Buffer.from(trimmedSalt, 'hex'),
      Buffer.from(`tryvibe:chat:dek:v${normalizedVersion}`, 'utf8'),
      KEY_LENGTH_BYTES,
    ),
  );
}

export function buildChatPayloadAad(ctx: ChatPayloadAadContext): Buffer {
  const canonical = `${ctx.sessionId}|${ctx.targetType}|${ctx.recordId}|${ctx.senderRole}|${ctx.visibility}`;
  return Buffer.from(canonical, 'utf8');
}

function resolveAadBuffer(aadContext: ChatPayloadAadContext | Buffer): Buffer {
  return Buffer.isBuffer(aadContext) ? aadContext : buildChatPayloadAad(aadContext);
}

export function isEncryptedChatPayload(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(CHAT_PAYLOAD_ENC_PREFIX);
}

export function encryptChatPayload(input: EncryptChatPayloadInput): string {
  if (!Buffer.isBuffer(input.dek) || input.dek.length !== KEY_LENGTH_BYTES) {
    throw new Error(
      `[ChatCrypto] encryptChatPayload requires a ${KEY_LENGTH_BYTES}-byte AES-256-GCM DEK.`,
    );
  }
  const iv = crypto.randomBytes(AES_GCM_IV_BYTES);
  const aadBuf = resolveAadBuffer(input.aadContext);
  const cipher = crypto.createCipheriv('aes-256-gcm', input.dek, iv, {
    authTagLength: AES_GCM_AUTH_TAG_BYTES,
  });
  cipher.setAAD(aadBuf);
  const encrypted = Buffer.concat([
    cipher.update(input.plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return `${CHAT_PAYLOAD_ENC_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('base64')}`;
}

export function decryptChatPayload(
  input: DecryptChatPayloadInput,
): DecryptChatPayloadResult {
  if (input.cryptoShredded || !input.dek) {
    return {
      ok: false,
      plaintext: CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
      error: 'CRYPTO_SHREDDED',
    };
  }

  if (
    !Buffer.isBuffer(input.dek) ||
    input.dek.length !== KEY_LENGTH_BYTES ||
    typeof input.ciphertext !== 'string' ||
    !input.ciphertext.startsWith(CHAT_PAYLOAD_ENC_PREFIX)
  ) {
    return {
      ok: false,
      plaintext: '',
      error: 'INVALID_FORMAT',
    };
  }

  const body = input.ciphertext.slice(CHAT_PAYLOAD_ENC_PREFIX.length);
  const parts = body.split(':');
  if (parts.length !== 3) {
    return {
      ok: false,
      plaintext: '',
      error: 'INVALID_FORMAT',
    };
  }

  const [ivHex, authTagHex, ciphertextB64] = parts;
  if (
    !HEX_IV_RE.test(ivHex) ||
    !HEX_TAG_RE.test(authTagHex) ||
    (ciphertextB64 !== '' && !BASE64_GENERAL_RE.test(ciphertextB64))
  ) {
    return {
      ok: false,
      plaintext: '',
      error: 'INVALID_FORMAT',
    };
  }

  try {
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const ciphertextBuf =
      ciphertextB64 === '' ? Buffer.alloc(0) : Buffer.from(ciphertextB64, 'base64');
    const aadBuf = resolveAadBuffer(input.aadContext);

    const decipher = crypto.createDecipheriv('aes-256-gcm', input.dek, iv, {
      authTagLength: AES_GCM_AUTH_TAG_BYTES,
    });
    decipher.setAAD(aadBuf);
    decipher.setAuthTag(authTag);

    const plaintextBuf = Buffer.concat([
      decipher.update(ciphertextBuf),
      decipher.final(),
    ]);
    return {
      ok: true,
      plaintext: plaintextBuf.toString('utf8'),
    };
  } catch {
    return {
      ok: false,
      plaintext: '',
      error: 'DECRYPTION_AUTH_FAILED',
    };
  }
}

// ----------------------------------------------------------------------------
// 3. Tamper-Evident HMAC-SHA256 Per-Session Message Hash Chain
// ----------------------------------------------------------------------------

function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const normalized: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      const propVal = record[key];
      if (propVal !== undefined) {
        normalized[key] = canonicalizeJsonValue(propVal);
      }
    }
    return normalized;
  }
  return value;
}

export function computeAttachmentsDigest(attachments: unknown): string {
  const normalized = attachments == null ? [] : canonicalizeJsonValue(attachments);
  const canonicalJson = JSON.stringify(normalized);
  return crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
}

function normalizeIsoTimestamp(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }
  return date.toISOString();
}

export function computeMessageIntegrityHash(
  input: ComputeMessageIntegrityHashInput,
): string {
  if (!Buffer.isBuffer(input.integritySecret) || input.integritySecret.length < 16) {
    throw new Error(
      '[ChatCrypto] computeMessageIntegrityHash requires a valid integritySecret Buffer.',
    );
  }
  const createdAtCanonical = normalizeIsoTimestamp(input.createdAtIso);
  const attachmentsDigest =
    input.attachmentsDigest !== undefined
      ? input.attachmentsDigest
      : computeAttachmentsDigest(input.attachments ?? []);

  const fields = [
    'tryvibe:chat:integrity:v1',
    input.sessionId,
    input.messageId,
    input.prevIntegrityHash,
    input.senderRole,
    input.visibility,
    createdAtCanonical,
    input.plaintext,
    attachmentsDigest,
  ];
  const canonicalPayload = fields
    .map((field) => `${Buffer.byteLength(field, 'utf8')}:${field}`)
    .join('\n');

  return crypto
    .createHmac('sha256', input.integritySecret)
    .update(canonicalPayload, 'utf8')
    .digest('hex');
}

function timingSafeHexEqual(actualHex: string, expectedHex: string): boolean {
  if (!HEX_64_RE.test(actualHex) || !HEX_64_RE.test(expectedHex)) {
    return false;
  }
  const actualBuf = Buffer.from(actualHex.toLowerCase(), 'hex');
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function verifySessionIntegrityChain(
  input: VerifySessionIntegrityChainInput,
): ChatSessionIntegrityAuditDto {
  const checkedAtIso = normalizeIsoTimestamp(input.checkedAt ?? new Date());
  const cryptoShreddedAtIso = input.cryptoShreddedAt
    ? normalizeIsoTimestamp(input.cryptoShreddedAt)
    : null;
  const keyVersion = parseKeyVersion(input.keyVersion ?? 1);
  const sortedMessages = [...input.messages].sort((a, b) => a.seqNo - b.seqNo);
  const isShredded = Boolean(input.cryptoShredded || cryptoShreddedAtIso);

  if (isShredded) {
    const legacyCount = sortedMessages.filter(
      (msg) => (msg.encryptionVersion ?? 0) === 0 && !msg.integrityHash && !msg.contentEnc,
    ).length;
    return {
      sessionId: input.sessionId,
      sessionCode: input.sessionCode ?? null,
      encryptionVersion: input.encryptionVersion,
      storageEncrypted: input.encryptionVersion >= 1,
      cryptoShredded: true,
      cryptoShreddedAt: cryptoShreddedAtIso,
      keyVersion,
      valid: false,
      totalMessages: sortedMessages.length,
      verifiedMessages: 0,
      legacyUnchainedMessages: legacyCount,
      brokenAtMessageId: null,
      brokenAtSeqNo: null,
      reason: ChatIntegrityChainReason.CRYPTO_SHREDDED,
      checkedAt: checkedAtIso,
    };
  }

  let sessionDek: Buffer | null = null;
  if (input.sessionKeySalt && input.masterKey) {
    try {
      sessionDek = deriveSessionDek(input.masterKey, input.sessionKeySalt, keyVersion);
    } catch {
      sessionDek = null;
    }
  }

  let expectedPrevHash: string = CHAT_INTEGRITY_GENESIS_HASH;
  let verifiedMessages = 0;
  let legacyUnchainedMessages = 0;

  for (const msg of sortedMessages) {
    const msgEncVersion = msg.encryptionVersion ?? 0;
    const isLegacyUnchained =
      msgEncVersion === 0 && !msg.integrityHash && !msg.contentEnc;

    if (isLegacyUnchained) {
      if (expectedPrevHash !== CHAT_INTEGRITY_GENESIS_HASH) {
        return {
          sessionId: input.sessionId,
          sessionCode: input.sessionCode ?? null,
          encryptionVersion: input.encryptionVersion,
          storageEncrypted: input.encryptionVersion >= 1,
          cryptoShredded: false,
          cryptoShreddedAt: null,
          keyVersion,
          valid: false,
          totalMessages: sortedMessages.length,
          verifiedMessages,
          legacyUnchainedMessages,
          brokenAtMessageId: msg.id,
          brokenAtSeqNo: msg.seqNo,
          reason: ChatIntegrityChainReason.CHAIN_LINK_BROKEN,
          checkedAt: checkedAtIso,
        };
      }
      legacyUnchainedMessages += 1;
      continue;
    }

    let plaintext: string;
    if (typeof msg.contentEnc === 'string' && msg.contentEnc.length > 0) {
      if (!sessionDek) {
        return {
          sessionId: input.sessionId,
          sessionCode: input.sessionCode ?? null,
          encryptionVersion: input.encryptionVersion,
          storageEncrypted: input.encryptionVersion >= 1,
          cryptoShredded: false,
          cryptoShreddedAt: null,
          keyVersion,
          valid: false,
          totalMessages: sortedMessages.length,
          verifiedMessages,
          legacyUnchainedMessages,
          brokenAtMessageId: msg.id,
          brokenAtSeqNo: msg.seqNo,
          reason: ChatIntegrityChainReason.DECRYPTION_AUTH_FAILED,
          checkedAt: checkedAtIso,
        };
      }
      const decrypted = decryptChatPayload({
        ciphertext: msg.contentEnc,
        dek: sessionDek,
        aadContext: {
          sessionId: input.sessionId,
          targetType: msg.aadTargetType ?? 'chat_message',
          recordId: msg.id,
          senderRole: msg.senderRole,
          visibility: msg.visibility,
        },
        cryptoShredded: false,
      });
      if (!decrypted.ok) {
        return {
          sessionId: input.sessionId,
          sessionCode: input.sessionCode ?? null,
          encryptionVersion: input.encryptionVersion,
          storageEncrypted: input.encryptionVersion >= 1,
          cryptoShredded: false,
          cryptoShreddedAt: null,
          keyVersion,
          valid: false,
          totalMessages: sortedMessages.length,
          verifiedMessages,
          legacyUnchainedMessages,
          brokenAtMessageId: msg.id,
          brokenAtSeqNo: msg.seqNo,
          reason: ChatIntegrityChainReason.DECRYPTION_AUTH_FAILED,
          checkedAt: checkedAtIso,
        };
      }
      plaintext = decrypted.plaintext;
    } else if (msgEncVersion >= 1 && msg.contentPlaintext == null) {
      return {
        sessionId: input.sessionId,
        sessionCode: input.sessionCode ?? null,
        encryptionVersion: input.encryptionVersion,
        storageEncrypted: input.encryptionVersion >= 1,
        cryptoShredded: false,
        cryptoShreddedAt: null,
        keyVersion,
        valid: false,
        totalMessages: sortedMessages.length,
        verifiedMessages,
        legacyUnchainedMessages,
        brokenAtMessageId: msg.id,
        brokenAtSeqNo: msg.seqNo,
        reason: ChatIntegrityChainReason.DECRYPTION_AUTH_FAILED,
        checkedAt: checkedAtIso,
      };
    } else {
      plaintext = msg.contentPlaintext ?? '';
    }

    if (!msg.prevIntegrityHash || msg.prevIntegrityHash !== expectedPrevHash) {
      return {
        sessionId: input.sessionId,
        sessionCode: input.sessionCode ?? null,
        encryptionVersion: input.encryptionVersion,
        storageEncrypted: input.encryptionVersion >= 1,
        cryptoShredded: false,
        cryptoShreddedAt: null,
        keyVersion,
        valid: false,
        totalMessages: sortedMessages.length,
        verifiedMessages,
        legacyUnchainedMessages,
        brokenAtMessageId: msg.id,
        brokenAtSeqNo: msg.seqNo,
        reason: ChatIntegrityChainReason.CHAIN_LINK_BROKEN,
        checkedAt: checkedAtIso,
      };
    }

    const expectedHash = computeMessageIntegrityHash({
      integritySecret: input.integritySecret,
      sessionId: input.sessionId,
      messageId: msg.id,
      prevIntegrityHash: msg.prevIntegrityHash,
      senderRole: msg.senderRole,
      visibility: msg.visibility,
      createdAtIso: msg.createdAt,
      plaintext,
      attachmentsDigest: msg.attachmentsDigest,
      attachments: msg.attachments,
    });

    if (!msg.integrityHash || !timingSafeHexEqual(msg.integrityHash, expectedHash)) {
      return {
        sessionId: input.sessionId,
        sessionCode: input.sessionCode ?? null,
        encryptionVersion: input.encryptionVersion,
        storageEncrypted: input.encryptionVersion >= 1,
        cryptoShredded: false,
        cryptoShreddedAt: null,
        keyVersion,
        valid: false,
        totalMessages: sortedMessages.length,
        verifiedMessages,
        legacyUnchainedMessages,
        brokenAtMessageId: msg.id,
        brokenAtSeqNo: msg.seqNo,
        reason: ChatIntegrityChainReason.HASH_MISMATCH,
        checkedAt: checkedAtIso,
      };
    }

    verifiedMessages += 1;
    expectedPrevHash = msg.integrityHash.toLowerCase();
  }

  return {
    sessionId: input.sessionId,
    sessionCode: input.sessionCode ?? null,
    encryptionVersion: input.encryptionVersion,
    storageEncrypted: input.encryptionVersion >= 1,
    cryptoShredded: false,
    cryptoShreddedAt: null,
    keyVersion,
    valid: true,
    totalMessages: sortedMessages.length,
    verifiedMessages,
    legacyUnchainedMessages,
    brokenAtMessageId: null,
    brokenAtSeqNo: null,
    reason: ChatIntegrityChainReason.VALID,
    checkedAt: checkedAtIso,
  };
}

// ----------------------------------------------------------------------------
// 4. HMAC-SHA256 Searchable Blind Index (Vietnamese + Business Codes + Phones)
// ----------------------------------------------------------------------------

export function normalizeVietnameseForBlindIndex(text: string): string {
  return foldVietnamese(text);
}

function normalizeVietnamesePhone(raw: string): {
  localZero: string;
  e164: string;
  last4: string;
} | null {
  const digits = raw.replace(/\D/g, '');
  let localZero: string;
  if (digits.startsWith('84') && (digits.length === 11 || digits.length === 12)) {
    localZero = `0${digits.slice(2)}`;
  } else if (digits.startsWith('0') && (digits.length === 10 || digits.length === 11)) {
    localZero = digits;
  } else {
    return null;
  }
  return {
    localZero,
    e164: `+84${localZero.slice(1)}`,
    last4: localZero.slice(-4),
  };
}

function compactBusinessCode(raw: string): string {
  return raw.replace(/[-_#\s]/g, '').toLowerCase();
}

function pushUniqueToken(target: string[], seen: Set<string>, token: string): void {
  const clean = token.trim();
  if (!clean || seen.has(clean)) {
    return;
  }
  seen.add(clean);
  target.push(clean);
}

interface ExtractedStructuredSpans {
  priorityTokens: string[];
  queryStructuredTokens: string[];
  remainingText: string;
}

function extractStructuredTokens(text: string): ExtractedStructuredSpans {
  const priorityTokens: string[] = [];
  const prioritySeen = new Set<string>();
  const queryTokens: string[] = [];
  const querySeen = new Set<string>();

  // Strip Layer-6 [REDACTED_*] tokens first
  let working = text.replace(REDACTED_PLACEHOLDER_RE, ' ');

  // 1) Explicit tel4:<4digits>
  working = working.replace(TEL4_EXPLICIT_RE, (_match, digits: string) => {
    const telToken = `tel4:${digits}`;
    pushUniqueToken(priorityTokens, prioritySeen, telToken);
    pushUniqueToken(priorityTokens, prioritySeen, digits);
    pushUniqueToken(queryTokens, querySeen, telToken);
    return ' ';
  });

  // 2) Emails
  working = working.replace(EMAIL_RE, (_match, email: string) => {
    const lowerEmail = email.toLowerCase();
    pushUniqueToken(priorityTokens, prioritySeen, lowerEmail);
    pushUniqueToken(queryTokens, querySeen, lowerEmail);
    const localPart = lowerEmail.split('@')[0] ?? '';
    if (localPart.length >= 3) {
      pushUniqueToken(priorityTokens, prioritySeen, localPart);
    }
    return ' ';
  });

  // 3) Known business codes (SF-..., ADM-..., ORD-..., ORD-EX-..., BL-..., TX-..., SKU-...)
  working = working.replace(KNOWN_BUSINESS_CODE_RE, (_match, code: string) => {
    const rawLower = code.replace(/^#/, '').toLowerCase();
    const compact = compactBusinessCode(rawLower);
    pushUniqueToken(priorityTokens, prioritySeen, compact);
    if (rawLower !== compact) {
      pushUniqueToken(priorityTokens, prioritySeen, rawLower);
    }
    pushUniqueToken(queryTokens, querySeen, compact);
    return ' ';
  });

  // 4) E-invoice codes (1C26T...)
  working = working.replace(EINVOICE_CODE_RE, (_match, code: string) => {
    const lower = code.toLowerCase();
    pushUniqueToken(priorityTokens, prioritySeen, lower);
    pushUniqueToken(queryTokens, querySeen, lower);
    return ' ';
  });

  // 5) Bank transfer references (FT..., VCB..., etc.)
  working = working.replace(BANK_TX_REF_RE, (_match, ref: string) => {
    const lower = ref.toLowerCase();
    pushUniqueToken(priorityTokens, prioritySeen, lower);
    pushUniqueToken(queryTokens, querySeen, lower);
    return ' ';
  });

  // 6) Generic hyphenated alphanumeric codes containing at least one digit
  working = working.replace(GENERIC_HYPHEN_CODE_RE, (_match, code: string) => {
    const rawLower = code.replace(/^#/, '').toLowerCase();
    const compact = compactBusinessCode(rawLower);
    pushUniqueToken(priorityTokens, prioritySeen, compact);
    if (rawLower !== compact) {
      pushUniqueToken(priorityTokens, prioritySeen, rawLower);
    }
    pushUniqueToken(queryTokens, querySeen, compact);
    return ' ';
  });

  // 7) Vietnamese phone numbers
  working = working.replace(VN_PHONE_RE, (fullMatch, phoneCandidate: string) => {
    const normalized = normalizeVietnamesePhone(phoneCandidate);
    if (!normalized) {
      return fullMatch;
    }
    pushUniqueToken(priorityTokens, prioritySeen, normalized.localZero);
    pushUniqueToken(priorityTokens, prioritySeen, normalized.e164);
    pushUniqueToken(priorityTokens, prioritySeen, `tel4:${normalized.last4}`);
    pushUniqueToken(priorityTokens, prioritySeen, normalized.last4);
    pushUniqueToken(queryTokens, querySeen, normalized.localZero);
    return ' ';
  });

  return {
    priorityTokens,
    queryStructuredTokens: queryTokens,
    remainingText: working,
  };
}

/**
 * Extracts normalized tokens for HMAC-SHA256 blind indexing.
 * Priority ordering ensures business codes, emails, and phone tokens are never truncated
 * before general Vietnamese/English content words, while preserving BOTH unaccented and
 * accented variants for Vietnamese terms.
 */
export function extractBlindIndexTokens(
  text: string,
  maxTokens = DEFAULT_BLIND_INDEX_MAX_TOKENS,
): string[] {
  if (typeof text !== 'string' || !text.trim() || maxTokens <= 0) {
    return [];
  }

  const normalizedInput = text.normalize('NFC');
  const { priorityTokens, remainingText } = extractStructuredTokens(normalizedInput);

  const unaccentedWords: string[] = [];
  const accentedVariants: string[] = [];
  const wordSeen = new Set<string>(priorityTokens);
  const accentedSeen = new Set<string>(priorityTokens);

  const matches = remainingText.match(UNICODE_WORD_RE) ?? [];
  for (const rawWord of matches) {
    const accented = rawWord.normalize('NFC').toLowerCase();
    const unaccented = normalizeVietnameseForBlindIndex(accented);
    if (unaccented.length < 2) {
      continue;
    }
    if (BLIND_INDEX_STOP_WORDS.has(unaccented)) {
      continue;
    }
    if (!wordSeen.has(unaccented)) {
      wordSeen.add(unaccented);
      unaccentedWords.push(unaccented);
    }
    if (accented !== unaccented && !accentedSeen.has(accented)) {
      accentedSeen.add(accented);
      accentedVariants.push(accented);
    }
  }

  const combined: string[] = [];
  const finalSeen = new Set<string>();
  for (const bucket of [priorityTokens, unaccentedWords, accentedVariants]) {
    for (const token of bucket) {
      if (combined.length >= maxTokens) {
        return combined;
      }
      pushUniqueToken(combined, finalSeen, token);
    }
  }

  return combined;
}

/**
 * Extracts canonical query tokens for blind-index search intersection (`@>`).
 * Uses compact canonical codes, normalized phones, exact emails, and unaccented
 * lowercase Vietnamese words so accented ("hoàn tiền", "sơ mi lụa") and unaccented
 * ("hoan tien", "so mi lua") queries both reliably match indexed rows.
 */
export function extractBlindIndexQueryTokens(
  rawQuery: string,
  maxTokens = DEFAULT_QUERY_BLIND_MAX_TOKENS,
): string[] {
  if (typeof rawQuery !== 'string' || !rawQuery.trim() || maxTokens <= 0) {
    return [];
  }

  const normalizedInput = rawQuery.normalize('NFC');
  const { queryStructuredTokens, remainingText } = extractStructuredTokens(normalizedInput);

  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const token of queryStructuredTokens) {
    if (tokens.length >= maxTokens) {
      return tokens;
    }
    pushUniqueToken(tokens, seen, token);
  }

  const matches = remainingText.match(UNICODE_WORD_RE) ?? [];
  const fallbackWords: string[] = [];

  for (const rawWord of matches) {
    const unaccented = normalizeVietnameseForBlindIndex(rawWord.normalize('NFC'));
    if (unaccented.length < 2) {
      continue;
    }
    if (BLIND_INDEX_STOP_WORDS.has(unaccented)) {
      fallbackWords.push(unaccented);
      continue;
    }
    if (tokens.length >= maxTokens) {
      break;
    }
    pushUniqueToken(tokens, seen, unaccented);
  }

  // If query consisted solely of stop-words (e.g. searching a single connector),
  // keep those normalized tokens rather than returning an empty query.
  if (tokens.length === 0 && fallbackWords.length > 0) {
    for (const word of fallbackWords) {
      if (tokens.length >= maxTokens) {
        break;
      }
      pushUniqueToken(tokens, seen, word);
    }
  }

  return tokens;
}

export function hashBlindIndexToken(token: string, blindIndexSecret: Buffer): string {
  if (!Buffer.isBuffer(blindIndexSecret) || blindIndexSecret.length < 16) {
    throw new Error('[ChatCrypto] hashBlindIndexToken requires a valid blindIndexSecret Buffer.');
  }
  return crypto
    .createHmac('sha256', blindIndexSecret)
    .update(`${CHAT_BLIND_INDEX_TOKEN_PREFIX}${token}`, 'utf8')
    .digest('hex')
    .slice(0, BLIND_INDEX_HASH_HEX_LEN);
}

export function buildBlindSearchHashes(
  text: string,
  blindIndexSecret: Buffer,
  maxTokens = DEFAULT_BLIND_INDEX_MAX_TOKENS,
): string[] {
  const tokens = extractBlindIndexTokens(text, maxTokens);
  const hashes: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const h = hashBlindIndexToken(token, blindIndexSecret);
    if (!seen.has(h)) {
      seen.add(h);
      hashes.push(h);
    }
  }
  return hashes;
}

export function buildSearchQueryBlindHashes(
  rawQuery: string,
  blindIndexSecret: Buffer,
  maxTokens = DEFAULT_QUERY_BLIND_MAX_TOKENS,
): string[] {
  const tokens = extractBlindIndexQueryTokens(rawQuery, maxTokens);
  const hashes: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const h = hashBlindIndexToken(token, blindIndexSecret);
    if (!seen.has(h)) {
      seen.add(h);
      hashes.push(h);
    }
  }
  return hashes;
}

export function mergeBlindSearchHashes(
  existing: readonly string[],
  additions: readonly string[],
  maxHashes = DEFAULT_SESSION_BLIND_MAX_HASHES,
): string[] {
  if (maxHashes <= 0) {
    return [];
  }
  const keptAdditions: string[] = [];
  const additionSet = new Set<string>();
  for (const hash of additions) {
    if (hash && !additionSet.has(hash)) {
      additionSet.add(hash);
      if (keptAdditions.length < maxHashes) {
        keptAdditions.push(hash);
      }
    }
  }
  const keepExistingCount = maxHashes - keptAdditions.length;
  if (keepExistingCount <= 0) {
    return keptAdditions;
  }
  const dedupExisting: string[] = [];
  const existingSet = new Set<string>();
  for (const hash of existing) {
    if (hash && !additionSet.has(hash) && !existingSet.has(hash)) {
      existingSet.add(hash);
      dedupExisting.push(hash);
    }
  }
  const recentExisting =
    dedupExisting.length > keepExistingCount
      ? dedupExisting.slice(dedupExisting.length - keepExistingCount)
      : dedupExisting;
  return [...recentExisting, ...keptAdditions];
}

// ----------------------------------------------------------------------------
// 5. High-Level Stateful Engine Wrapper (`ChatCryptoEngine`)
// ----------------------------------------------------------------------------

export type ChatCryptoEngineEncryptInput =
  | {
      plaintext: string;
      dek: Buffer;
      aadContext: ChatPayloadAadContext | Buffer;
    }
  | {
      plaintext: string;
      sessionKeySalt: string;
      keyVersion?: number;
      aadContext: ChatPayloadAadContext | Buffer;
    };

export type ChatCryptoEngineDecryptInput =
  | {
      ciphertext: string | null | undefined;
      dek: Buffer | null | undefined;
      aadContext: ChatPayloadAadContext | Buffer;
      cryptoShredded?: boolean;
    }
  | {
      ciphertext: string | null | undefined;
      sessionKeySalt: string | null | undefined;
      keyVersion?: number;
      aadContext: ChatPayloadAadContext | Buffer;
      cryptoShredded?: boolean;
    };

export class ChatCryptoEngine {
  readonly keyring: ChatCryptoKeyring;

  constructor(options: ResolveChatCryptoKeyringOptions = {}) {
    this.keyring = resolveChatCryptoKeyring(options);
  }

  static fromEnv(
    env: Record<string, string | undefined> = process.env,
    options: Omit<ResolveChatCryptoKeyringOptions, 'env'> = {},
  ): ChatCryptoEngine {
    return new ChatCryptoEngine({ ...options, env });
  }

  get activeKeyVersion(): number {
    return this.keyring.activeKeyVersion;
  }

  get keySource(): ChatCryptoKeySource {
    return this.keyring.source;
  }

  get integritySecret(): Buffer {
    return this.keyring.integrityHmacSecret;
  }

  get blindIndexSecret(): Buffer {
    return this.keyring.blindIndexSecret;
  }

  getMasterKey(keyVersion = this.keyring.activeKeyVersion): Buffer {
    const key = this.keyring.masterKeysByVersion[keyVersion];
    if (!key) {
      throw new Error(
        `[ChatCrypto] Master key version v${keyVersion} is not loaded in keyring (available: ${Object.keys(this.keyring.masterKeysByVersion).join(', ')}).`,
      );
    }
    return key;
  }

  generateSessionKeySalt(): string {
    return generateSessionKeySalt();
  }

  deriveSessionDek(
    sessionKeySalt: string,
    keyVersion = this.keyring.activeKeyVersion,
  ): Buffer {
    return deriveSessionDek(this.getMasterKey(keyVersion), sessionKeySalt, keyVersion);
  }

  encryptPayload(input: ChatCryptoEngineEncryptInput): string {
    const dek =
      'dek' in input
        ? input.dek
        : this.deriveSessionDek(input.sessionKeySalt, input.keyVersion);
    return encryptChatPayload({
      plaintext: input.plaintext,
      dek,
      aadContext: input.aadContext,
    });
  }

  decryptPayload(input: ChatCryptoEngineDecryptInput): DecryptChatPayloadResult {
    if (input.cryptoShredded) {
      return {
        ok: false,
        plaintext: CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
        error: 'CRYPTO_SHREDDED',
      };
    }

    let dek: Buffer | null | undefined;
    if ('dek' in input) {
      dek = input.dek;
    } else if (!input.sessionKeySalt) {
      return {
        ok: false,
        plaintext: CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
        error: 'CRYPTO_SHREDDED',
      };
    } else {
      try {
        dek = this.deriveSessionDek(input.sessionKeySalt, input.keyVersion);
      } catch {
        return {
          ok: false,
          plaintext: '',
          error: 'DECRYPTION_AUTH_FAILED',
        };
      }
    }

    return decryptChatPayload({
      ciphertext: input.ciphertext,
      dek,
      aadContext: input.aadContext,
      cryptoShredded: input.cryptoShredded,
    });
  }

  computeAttachmentsDigest(attachments: unknown): string {
    return computeAttachmentsDigest(attachments);
  }

  computeMessageIntegrityHash(
    input: Omit<ComputeMessageIntegrityHashInput, 'integritySecret'>,
  ): string {
    return computeMessageIntegrityHash({
      ...input,
      integritySecret: this.keyring.integrityHmacSecret,
    });
  }

  verifySessionIntegrityChain(
    input: Omit<VerifySessionIntegrityChainInput, 'masterKey' | 'integritySecret'> & {
      keyVersion?: number;
    },
  ): ChatSessionIntegrityAuditDto {
    const version = input.keyVersion ?? this.keyring.activeKeyVersion;
    const masterKey = this.keyring.masterKeysByVersion[version] ?? null;
    return verifySessionIntegrityChain({
      ...input,
      keyVersion: version,
      masterKey,
      integritySecret: this.keyring.integrityHmacSecret,
    });
  }

  extractBlindIndexTokens(
    text: string,
    maxTokens = DEFAULT_BLIND_INDEX_MAX_TOKENS,
  ): string[] {
    return extractBlindIndexTokens(text, maxTokens);
  }

  buildBlindSearchHashes(
    text: string,
    maxTokens = DEFAULT_BLIND_INDEX_MAX_TOKENS,
  ): string[] {
    return buildBlindSearchHashes(text, this.keyring.blindIndexSecret, maxTokens);
  }

  buildSearchQueryBlindHashes(
    rawQuery: string,
    maxTokens = DEFAULT_QUERY_BLIND_MAX_TOKENS,
  ): string[] {
    return buildSearchQueryBlindHashes(rawQuery, this.keyring.blindIndexSecret, maxTokens);
  }

  mergeBlindSearchHashes(
    existing: readonly string[],
    additions: readonly string[],
    maxHashes = DEFAULT_SESSION_BLIND_MAX_HASHES,
  ): string[] {
    return mergeBlindSearchHashes(existing, additions, maxHashes);
  }

  /** Safe JSON representation that never exposes raw secret key bytes. */
  toJSON(): {
    source: ChatCryptoKeySource;
    activeKeyVersion: number;
    availableKeyVersions: number[];
  } {
    return {
      source: this.keyring.source,
      activeKeyVersion: this.keyring.activeKeyVersion,
      availableKeyVersions: Object.keys(this.keyring.masterKeysByVersion)
        .map((v) => Number.parseInt(v, 10))
        .sort((a, b) => a - b),
    };
  }
}
