import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encryptPiiContent } from './chat-session-service.js';
import {
  DEV_DEFAULT_INTERNAL_SERVICE_SECRET,
  loadConfig,
  MIN_INTERNAL_SERVICE_SECRET_CHARS,
  MIN_PII_ENCRYPTION_KEY_BYTES,
} from './config.js';

describe('P1.1 MCP Copilot Independent CHAT_PII_ENCRYPTION_KEY Fail-Closed Guard', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'atelier-mcp-p11-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('aborts fail-closed in NODE_ENV=production when CHAT_PII_ENCRYPTION_KEY is missing or empty', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        INTERNAL_SERVICE_SECRET: 'prod-internal-service-secret-0123456789',
      }),
    ).toThrow(/CHAT_PII_ENCRYPTION_KEY/);

    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        INTERNAL_SERVICE_SECRET: 'prod-internal-service-secret-0123456789',
        CHAT_PII_ENCRYPTION_KEY: '   ',
      }),
    ).toThrow(/CHAT_PII_ENCRYPTION_KEY/);
  });

  it('aborts fail-closed in APP_ENV=production when CHAT_PII_ENCRYPTION_KEY is missing', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'development',
        APP_ENV: 'production',
        INTERNAL_SERVICE_SECRET: 'prod-internal-service-secret-0123456789',
      }),
    ).toThrow(/CHAT_PII_ENCRYPTION_KEY/);
  });

  it('aborts fail-closed in production when CHAT_PII_ENCRYPTION_KEY is shorter than 32 UTF-8 bytes', () => {
    const shortKey = 'a'.repeat(MIN_PII_ENCRYPTION_KEY_BYTES - 1);
    expect(Buffer.byteLength(shortKey, 'utf8')).toBe(31);

    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        INTERNAL_SERVICE_SECRET: 'prod-internal-service-secret-0123456789',
        CHAT_PII_ENCRYPTION_KEY: shortKey,
      }),
    ).toThrow(/at least 32 UTF-8 bytes/);
  });

  it('aborts fail-closed in production when CHAT_PII_ENCRYPTION_KEY equals INTERNAL_SERVICE_SECRET or the dev default secret', () => {
    const sharedSecret = 'same-32-byte-secret-value-for-both-keys!!';
    expect(Buffer.byteLength(sharedSecret, 'utf8')).toBeGreaterThanOrEqual(32);

    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        INTERNAL_SERVICE_SECRET: sharedSecret,
        CHAT_PII_ENCRYPTION_KEY: sharedSecret,
      }),
    ).toThrow(/independent from INTERNAL_SERVICE_SECRET/);

    // Even if INTERNAL_SERVICE_SECRET is rotated, dev default value must never be accepted
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        INTERNAL_SERVICE_SECRET: 'completely-different-prod-internal-secret-9999',
        CHAT_PII_ENCRYPTION_KEY: DEV_DEFAULT_INTERNAL_SERVICE_SECRET,
      }),
    ).toThrow(/CHAT_PII_ENCRYPTION_KEY/);
  });

  const PROD_INFRA_ENV = {
    RAG_VECTOR_DATABASE_URL: 'postgresql://svc_rag:ProdStrongRagPass_987654!@10.0.0.10:5432/rag_vector_db',
    REDIS_URL: 'redis://:ProdStrongRedisPass_987654!@10.0.0.11:6379',
    MEILISEARCH_MASTER_KEY: 'ProdStrongMeiliMasterKey_987654321!',
  };

  it('succeeds in production with an independent 32+ byte CHAT_PII_ENCRYPTION_KEY and strong infra secrets', () => {
    const independentKek = 'prod_independent_chat_pii_kek_2026_32bytes_plus!';
    const internalSecret = 'prod_independent_internal_svc_secret_2026_value!';

    const cfg = loadConfig({
      NODE_ENV: 'production',
      INTERNAL_SERVICE_SECRET: internalSecret,
      CHAT_PII_ENCRYPTION_KEY: independentKek,
      ...PROD_INFRA_ENV,
    });

    expect(cfg.piiEncryptionSecret).toBe(independentKek);
    expect(cfg.internalServiceSecret).toBe(internalSecret);
    expect(cfg.piiEncryptionSecret).not.toBe(cfg.internalServiceSecret);
    expect(cfg.aiProvider).toBe('ollama');
  });

  it('[V-24] aborts fail-closed in production when RAG_VECTOR_DATABASE_URL, REDIS_URL, or MEILISEARCH_MASTER_KEY are missing or use dev defaults', () => {
    const validBase = {
      NODE_ENV: 'production',
      INTERNAL_SERVICE_SECRET: 'prod_independent_internal_svc_secret_2026_value!',
      CHAT_PII_ENCRYPTION_KEY: 'prod_independent_chat_pii_kek_2026_32bytes_plus!',
      ...PROD_INFRA_ENV,
    };

    expect(() =>
      loadConfig({ ...validBase, RAG_VECTOR_DATABASE_URL: '' }),
    ).toThrow(/RAG_VECTOR_DATABASE_URL/);
    expect(() =>
      loadConfig({
        ...validBase,
        RAG_VECTOR_DATABASE_URL: 'postgresql://svc_rag:Atelier_Rag2026!@127.0.0.1:5432/rag_vector_db',
      }),
    ).toThrow(/RAG_VECTOR_DATABASE_URL/);
    expect(() =>
      loadConfig({ ...validBase, REDIS_URL: 'redis://:Atelier_Redis2026!@127.0.0.1:6379' }),
    ).toThrow(/REDIS_URL/);
    expect(() =>
      loadConfig({ ...validBase, MEILISEARCH_MASTER_KEY: 'Atelier_Meili2026!' }),
    ).toThrow(/MEILISEARCH_MASTER_KEY/);
  });

  it('reads independent KEK from CHAT_PII_ENCRYPTION_KEY_FILE (Docker /run/secrets or Vault) and enforces all fail-closed checks', () => {
    const validKeyPath = join(tempDir, 'chat_pii_kek.txt');
    const validKek = 'vault_mounted_independent_chat_pii_kek_2026_strong!';
    writeFileSync(validKeyPath, `${validKek}\n`, 'utf8');

    const cfg = loadConfig({
      APP_ENV: 'production',
      INTERNAL_SERVICE_SECRET: 'prod_internal_secret_separate_from_vault_kek_2026',
      CHAT_PII_ENCRYPTION_KEY_FILE: validKeyPath,
      ...PROD_INFRA_ENV,
    });
    expect(cfg.piiEncryptionSecret).toBe(validKek);

    // Missing secret file -> throws fail-closed
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        INTERNAL_SERVICE_SECRET: 'prod_internal_secret_separate_from_vault_kek_2026',
        CHAT_PII_ENCRYPTION_KEY_FILE: join(tempDir, 'nonexistent_kek.txt'),
      }),
    ).toThrow(/CHAT_PII_ENCRYPTION_KEY_FILE/);

    // Secret file containing KEK identical to INTERNAL_SERVICE_SECRET -> throws fail-closed
    const duplicateKeyPath = join(tempDir, 'dup_kek.txt');
    const sharedSecret = 'vault_shared_secret_that_must_be_rejected_32b!';
    writeFileSync(duplicateKeyPath, `${sharedSecret}\n`, 'utf8');
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        INTERNAL_SERVICE_SECRET: sharedSecret,
        CHAT_PII_ENCRYPTION_KEY_FILE: duplicateKeyPath,
      }),
    ).toThrow(/independent from INTERNAL_SERVICE_SECRET/);
  });

  it('preserves safe dev fallback in development and test environments', () => {
    const devCfg = loadConfig({ NODE_ENV: 'development' });
    expect(devCfg.piiEncryptionSecret).toBe(DEV_DEFAULT_INTERNAL_SERVICE_SECRET);
    expect(devCfg.internalServiceSecret).toBe(DEV_DEFAULT_INTERNAL_SERVICE_SECRET);
    expect(devCfg.host).toBe('127.0.0.1');

    const testCfg = loadConfig({
      NODE_ENV: 'test',
      INTERNAL_SERVICE_SECRET: 'local-test-internal-secret',
    });
    expect(testCfg.piiEncryptionSecret).toBe('local-test-internal-secret');
    expect(testCfg.host).toBe('127.0.0.1');
  });

  it('[SEC-AI-01] fails closed in production on missing, short (<16), or dev-default INTERNAL_SERVICE_SECRET and refuses empty secret in encryptPiiContent', () => {
    const validKek = 'prod_independent_chat_pii_kek_2026_32bytes_plus!';

    // Missing INTERNAL_SERVICE_SECRET in NODE_ENV=production -> throws
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        CHAT_PII_ENCRYPTION_KEY: validKek,
      }),
    ).toThrow(/INTERNAL_SERVICE_SECRET/);

    // Missing INTERNAL_SERVICE_SECRET in APP_ENV=production -> throws
    expect(() =>
      loadConfig({
        NODE_ENV: 'development',
        APP_ENV: 'production',
        CHAT_PII_ENCRYPTION_KEY: validKek,
      }),
    ).toThrow(/INTERNAL_SERVICE_SECRET/);

    // Short INTERNAL_SERVICE_SECRET (<16 chars) -> throws
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        INTERNAL_SERVICE_SECRET: 'a'.repeat(MIN_INTERNAL_SERVICE_SECRET_CHARS - 1),
        CHAT_PII_ENCRYPTION_KEY: validKek,
      }),
    ).toThrow(/INTERNAL_SERVICE_SECRET/);

    // Hardcoded dev default INTERNAL_SERVICE_SECRET in production -> throws
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        INTERNAL_SERVICE_SECRET: DEV_DEFAULT_INTERNAL_SERVICE_SECRET,
        CHAT_PII_ENCRYPTION_KEY: validKek,
      }),
    ).toThrow(/INTERNAL_SERVICE_SECRET/);

    // Empty secret passed to encryptPiiContent MUST NOT fall back to hardcoded dev secret
    expect(() => encryptPiiContent('sensitive pii', '')).toThrow(
      /Missing encryption secret/,
    );
  });
});
