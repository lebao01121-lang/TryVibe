import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ALL_CHAT_INTEGRITY_CHAIN_REASONS,
  ALL_CHAT_SOCKET_EVENTS,
  ChatIntegrityChainReason,
  ChatIntegrityChainReasonSchema,
  ChatSessionDtoSchema,
  ChatSessionIntegrityAuditDtoSchema,
} from '@atelier/contracts';
import {
  CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
  CHAT_ENCRYPTED_PREVIEW_PLACEHOLDER_VI,
  CHAT_INTEGRITY_GENESIS_HASH,
  CHAT_PAYLOAD_ENC_PREFIX,
  ChatCryptoEngine,
  buildBlindSearchHashes,
  buildChatPayloadAad,
  buildSearchQueryBlindHashes,
  computeAttachmentsDigest,
  computeMessageIntegrityHash,
  decryptChatPayload,
  deriveSessionDek,
  encryptChatPayload,
  extractBlindIndexQueryTokens,
  extractBlindIndexTokens,
  generateSessionKeySalt,
  isEncryptedChatPayload,
  mergeBlindSearchHashes,
  normalizeChatCryptoKeyMaterial,
  normalizeVietnameseForBlindIndex,
  resolveChatCryptoKeyring,
  verifySessionIntegrityChain,
  type VerifiableChatChainMessage,
} from './chat-crypto';

const tempDirsToCleanup: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirsToCleanup.push(dir);
  return dir;
}

function isSubset(needle: readonly string[], haystack: readonly string[]): boolean {
  const set = new Set(haystack);
  return needle.length > 0 && needle.every((item) => set.has(item));
}

afterEach(() => {
  while (tempDirsToCleanup.length > 0) {
    const dir = tempDirsToCleanup.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@atelier/ai-harness — ChatCrypto Core Engine & Contracts', () => {
  describe('Contracts backward compatibility & new Integrity Audit schemas', () => {
    it('preserves ALL_CHAT_SOCKET_EVENTS.length === 9 and validates ChatIntegrityChainReason + ChatSessionIntegrityAuditDtoSchema', () => {
      expect(ALL_CHAT_SOCKET_EVENTS).toHaveLength(9);
      expect(ALL_CHAT_INTEGRITY_CHAIN_REASONS).toEqual([
        'VALID',
        'HASH_MISMATCH',
        'CHAIN_LINK_BROKEN',
        'DECRYPTION_AUTH_FAILED',
        'CRYPTO_SHREDDED',
      ]);

      for (const reason of ALL_CHAT_INTEGRITY_CHAIN_REASONS) {
        expect(ChatIntegrityChainReasonSchema.parse(reason)).toBe(reason);
      }

      const audit = ChatSessionIntegrityAuditDtoSchema.parse({
        sessionId: 'sess-audit-1',
        sessionCode: 'SF-20261220-0001',
        encryptionVersion: 1,
        storageEncrypted: true,
        cryptoShredded: false,
        cryptoShreddedAt: null,
        keyVersion: 1,
        valid: true,
        totalMessages: 5,
        verifiedMessages: 5,
        legacyUnchainedMessages: 0,
        brokenAtMessageId: null,
        brokenAtSeqNo: null,
        reason: ChatIntegrityChainReason.VALID,
        checkedAt: '2026-12-20T16:30:00.000Z',
      });
      expect(audit.valid).toBe(true);
      expect(audit.storageEncrypted).toBe(true);

      // Backward compatibility: ChatSessionDtoSchema still accepts payloads WITHOUT new optional fields
      const legacySession = ChatSessionDtoSchema.parse({
        id: 'sess-legacy-1',
        sessionCode: 'SF-20261201-0001',
        channel: 'STOREFRONT',
        status: 'ACTIVE',
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:05:00.000Z',
      });
      expect(legacySession.encryptionVersion).toBeUndefined();
      expect(legacySession.cryptoShreddedAt).toBeUndefined();
      expect(legacySession.storageEncrypted).toBeUndefined();

      // And accepts the new optional encryption fields
      const encryptedSession = ChatSessionDtoSchema.parse({
        ...legacySession,
        encryptionVersion: 1,
        cryptoShreddedAt: null,
        storageEncrypted: true,
      });
      expect(encryptedSession.encryptionVersion).toBe(1);
      expect(encryptedSession.cryptoShreddedAt).toBeNull();
      expect(encryptedSession.storageEncrypted).toBe(true);
    });
  });

  describe('Key normalization, Vault *_FILE support, rotation & startup bootstrap', () => {
    it('normalizes 64-char hex, 32-byte base64, 32-byte base64url, and >=32 UTF-8 bytes; rejects short secrets', () => {
      const raw32 = crypto.randomBytes(32);

      const fromHex = normalizeChatCryptoKeyMaterial(
        raw32.toString('hex'),
        'storage-master',
        'CHAT_STORAGE_MASTER_KEY',
      );
      expect(fromHex.equals(raw32)).toBe(true);

      const fromB64 = normalizeChatCryptoKeyMaterial(
        raw32.toString('base64'),
        'storage-master',
        'CHAT_STORAGE_MASTER_KEY',
      );
      expect(fromB64.equals(raw32)).toBe(true);

      const fromB64Url = normalizeChatCryptoKeyMaterial(
        raw32.toString('base64url'),
        'storage-master',
        'CHAT_STORAGE_MASTER_KEY',
      );
      expect(fromB64Url.equals(raw32)).toBe(true);

      const fromUtf8A = normalizeChatCryptoKeyMaterial(
        'tryvibe-atelier-long-utf8-passphrase-for-chat-crypto-2026!',
        'storage-master',
        'CHAT_STORAGE_MASTER_KEY',
      );
      const fromUtf8B = normalizeChatCryptoKeyMaterial(
        'tryvibe-atelier-long-utf8-passphrase-for-chat-crypto-2026!',
        'integrity-hmac',
        'CHAT_INTEGRITY_HMAC_SECRET',
      );
      expect(fromUtf8A.length).toBe(32);
      expect(fromUtf8B.length).toBe(32);
      // Domain separation by purpose ensures distinct derived keys even if passphrase collides
      expect(fromUtf8A.equals(fromUtf8B)).toBe(false);

      expect(() =>
        normalizeChatCryptoKeyMaterial('too-short-secret', 'storage-master', 'CHAT_STORAGE_MASTER_KEY'),
      ).toThrow(/CHAT_STORAGE_MASTER_KEY/);
    });

    it('fails closed in production when any of the 3 keys is missing and succeeds when all 3 are provided (including *_FILE)', () => {
      expect(() =>
        resolveChatCryptoKeyring({
          env: { NODE_ENV: 'production' },
        }),
      ).toThrow(
        /CHAT_STORAGE_MASTER_KEY.*CHAT_INTEGRITY_HMAC_SECRET.*CHAT_BLIND_INDEX_SECRET/,
      );

      expect(() =>
        resolveChatCryptoKeyring({
          env: {
            APP_ENV: 'production',
            CHAT_STORAGE_MASTER_KEY: crypto.randomBytes(32).toString('hex'),
          },
        }),
      ).toThrow(/CHAT_INTEGRITY_HMAC_SECRET.*CHAT_BLIND_INDEX_SECRET/);

      const dir = createTempDir('chat-crypto-vault-');
      const masterFile = path.join(dir, 'master.key');
      const integrityFile = path.join(dir, 'integrity.key');
      const blindFile = path.join(dir, 'blind.key');

      const k1 = crypto.randomBytes(32).toString('hex');
      const k2 = crypto.randomBytes(32).toString('base64');
      const k3 = 'tryvibe-blind-index-production-passphrase-32bytes-ok';
      fs.writeFileSync(masterFile, `${k1}\n`, 'utf8');
      fs.writeFileSync(integrityFile, `${k2}\n`, 'utf8');
      fs.writeFileSync(blindFile, `${k3}\n`, 'utf8');

      const keyring = resolveChatCryptoKeyring({
        env: {
          NODE_ENV: 'production',
          CHAT_STORAGE_MASTER_KEY_FILE: masterFile,
          CHAT_INTEGRITY_HMAC_SECRET_FILE: integrityFile,
          CHAT_BLIND_INDEX_SECRET_FILE: blindFile,
        },
      });
      expect(keyring.source).toBe('env');
      expect(keyring.masterKey.toString('hex')).toBe(k1);
      expect(keyring.integrityHmacSecret.toString('base64')).toBe(k2);
      expect(keyring.blindIndexSecret.length).toBe(32);
    });

    it('supports versioned master key rotation (CHAT_STORAGE_MASTER_KEY_V1 + V2)', () => {
      const kV1 = crypto.randomBytes(32).toString('hex');
      const kV2 = crypto.randomBytes(32).toString('hex');
      const engine = ChatCryptoEngine.fromEnv({
        NODE_ENV: 'production',
        CHAT_CRYPTO_KEY_VERSION: '2',
        CHAT_STORAGE_MASTER_KEY_V1: kV1,
        CHAT_STORAGE_MASTER_KEY_V2: kV2,
        CHAT_INTEGRITY_HMAC_SECRET: crypto.randomBytes(32).toString('hex'),
        CHAT_BLIND_INDEX_SECRET: crypto.randomBytes(32).toString('hex'),
      });

      expect(engine.activeKeyVersion).toBe(2);
      expect(engine.getMasterKey(1).toString('hex')).toBe(kV1);
      expect(engine.getMasterKey(2).toString('hex')).toBe(kV2);

      const salt = engine.generateSessionKeySalt();
      const aad = {
        sessionId: 'sess-rot',
        targetType: 'chat_message',
        recordId: 'msg-1',
        senderRole: 'USER',
        visibility: 'PUBLIC',
      };

      const ctV1 = engine.encryptPayload({
        plaintext: 'Đơn cũ mã hóa bằng key v1',
        sessionKeySalt: salt,
        keyVersion: 1,
        aadContext: aad,
      });
      const ctV2 = engine.encryptPayload({
        plaintext: 'Đơn mới mã hóa bằng key v2',
        sessionKeySalt: salt,
        aadContext: aad,
      });

      expect(
        engine.decryptPayload({
          ciphertext: ctV1,
          sessionKeySalt: salt,
          keyVersion: 1,
          aadContext: aad,
        }),
      ).toEqual({ ok: true, plaintext: 'Đơn cũ mã hóa bằng key v1' });

      expect(
        engine.decryptPayload({
          ciphertext: ctV1,
          sessionKeySalt: salt,
          keyVersion: 2,
          aadContext: aad,
        }).error,
      ).toBe('DECRYPTION_AUTH_FAILED');

      expect(
        engine.decryptPayload({
          ciphertext: ctV2,
          sessionKeySalt: salt,
          keyVersion: 2,
          aadContext: aad,
        }),
      ).toEqual({ ok: true, plaintext: 'Đơn mới mã hóa bằng key v2' });

      const json = JSON.stringify(engine);
      expect(json).not.toContain(kV1);
      expect(json).not.toContain(kV2);
    });

    it('uses deterministic isolated 32-byte keys in Vitest mode and persists atomic local-dev secrets outside Vitest', () => {
      const vitestA1 = resolveChatCryptoKeyring({
        env: { NODE_ENV: 'test', VITEST: 'true', VITEST_WORKER_ID: 'worker-1' },
      });
      const vitestA2 = resolveChatCryptoKeyring({
        env: { NODE_ENV: 'test', VITEST: 'true', VITEST_WORKER_ID: 'worker-1' },
      });
      const vitestB = resolveChatCryptoKeyring({
        env: { NODE_ENV: 'test', VITEST: 'true', VITEST_WORKER_ID: 'worker-2' },
      });

      expect(vitestA1.source).toBe('vitest-deterministic');
      expect(vitestA1.masterKey.equals(vitestA2.masterKey)).toBe(true);
      expect(vitestA1.masterKey.equals(vitestA1.integrityHmacSecret)).toBe(false);
      expect(vitestA1.integrityHmacSecret.equals(vitestA1.blindIndexSecret)).toBe(false);
      expect(vitestA1.masterKey.equals(vitestB.masterKey)).toBe(false);

      // Local dev bootstrap (non-production, non-Vitest)
      const devDir = createTempDir('chat-crypto-local-');
      const localSecretsPath = path.join(devDir, 'secrets', 'chat-crypto.local.json');

      const firstBoot = resolveChatCryptoKeyring({
        env: { NODE_ENV: 'development' },
        localSecretsPath,
      });
      expect(firstBoot.source).toBe('local-file');
      expect(fs.existsSync(localSecretsPath)).toBe(true);

      const persisted = JSON.parse(fs.readFileSync(localSecretsPath, 'utf8'));
      expect(persisted.CHAT_STORAGE_MASTER_KEY).toMatch(/^[0-9a-f]{64}$/);
      expect(persisted.CHAT_INTEGRITY_HMAC_SECRET).toMatch(/^[0-9a-f]{64}$/);
      expect(persisted.CHAT_BLIND_INDEX_SECRET).toMatch(/^[0-9a-f]{64}$/);

      // Second boot reuses the exact same keys so dev chat sessions stay decryptable
      const secondBoot = resolveChatCryptoKeyring({
        env: { NODE_ENV: 'development' },
        localSecretsPath,
      });
      expect(secondBoot.source).toBe('local-file');
      expect(secondBoot.masterKey.equals(firstBoot.masterKey)).toBe(true);
      expect(secondBoot.integrityHmacSecret.equals(firstBoot.integrityHmacSecret)).toBe(true);
      expect(secondBoot.blindIndexSecret.equals(firstBoot.blindIndexSecret)).toBe(true);
    });
  });

  describe('Per-Session HKDF-SHA256 + AES-256-GCM Encryption & AAD Tamper Detection', () => {
    it('derives distinct session DEKs, generates fresh IV per encryption, and round-trips Vietnamese UTF-8 + empty strings', () => {
      const masterKey = crypto.randomBytes(32);
      const saltA = generateSessionKeySalt();
      const saltB = generateSessionKeySalt();
      expect(saltA).toMatch(/^[0-9a-f]{64}$/);
      expect(saltA).not.toBe(saltB);

      const dekA1 = deriveSessionDek(masterKey, saltA, 1);
      const dekA2 = deriveSessionDek(masterKey, saltA, 1);
      const dekB = deriveSessionDek(masterKey, saltB, 1);
      expect(dekA1.length).toBe(32);
      expect(dekA1.equals(dekA2)).toBe(true);
      expect(dekA1.equals(dekB)).toBe(false);

      const aadContext = {
        sessionId: 'sess-001',
        targetType: 'chat_message',
        recordId: 'msg-001',
        senderRole: 'USER',
        visibility: 'PUBLIC',
      };
      expect(buildChatPayloadAad(aadContext).toString('utf8')).toBe(
        'sess-001|chat_message|msg-001|USER|PUBLIC',
      );

      const plaintext =
        'Chị muốn đổi size áo sơ mi lụa đơn ORD-2026-0042 sang size M giúp chị nhé 👗✨';
      const ct1 = encryptChatPayload({ plaintext, dek: dekA1, aadContext });
      const ct2 = encryptChatPayload({ plaintext, dek: dekA1, aadContext });

      expect(isEncryptedChatPayload(ct1)).toBe(true);
      expect(ct1.startsWith(CHAT_PAYLOAD_ENC_PREFIX)).toBe(true);
      expect(ct1).not.toBe(ct2); // Fresh random 12-byte IV every time
      expect(ct1).not.toContain('ORD-2026-0042');
      expect(ct1).not.toContain('lụa');

      expect(decryptChatPayload({ ciphertext: ct1, dek: dekA1, aadContext })).toEqual({
        ok: true,
        plaintext,
      });
      expect(decryptChatPayload({ ciphertext: ct2, dek: dekA1, aadContext })).toEqual({
        ok: true,
        plaintext,
      });

      // Empty string plaintext round-trip
      const emptyCt = encryptChatPayload({ plaintext: '', dek: dekA1, aadContext });
      expect(decryptChatPayload({ ciphertext: emptyCt, dek: dekA1, aadContext })).toEqual({
        ok: true,
        plaintext: '',
      });
    });

    it('detects ciphertext bit-flips, authTag tampering, cross-row swap, visibility downgrade, and safely handles Crypto-Shred', () => {
      const masterKey = crypto.randomBytes(32);
      const salt = generateSessionKeySalt();
      const dek = deriveSessionDek(masterKey, salt);
      const aadWhisper = {
        sessionId: 'sess-002',
        targetType: 'chat_message',
        recordId: 'msg-whisper-1',
        senderRole: 'AI_ASSISTANT',
        visibility: 'INTERNAL_WHISPER',
      };

      const ct = encryptChatPayload({
        plaintext: 'Phân tích nội bộ: đơn ORD-2026-0099 có rủi ro gian lận biên lai.',
        dek,
        aadContext: aadWhisper,
      });

      // 1) Visibility downgrade attack (INTERNAL_WHISPER -> PUBLIC)
      const downgraded = decryptChatPayload({
        ciphertext: ct,
        dek,
        aadContext: { ...aadWhisper, visibility: 'PUBLIC' },
      });
      expect(downgraded).toEqual({
        ok: false,
        plaintext: '',
        error: 'DECRYPTION_AUTH_FAILED',
      });

      // 2) Cross-row ciphertext swap (different recordId or sessionId)
      expect(
        decryptChatPayload({
          ciphertext: ct,
          dek,
          aadContext: { ...aadWhisper, recordId: 'msg-other-2' },
        }).error,
      ).toBe('DECRYPTION_AUTH_FAILED');
      expect(
        decryptChatPayload({
          ciphertext: ct,
          dek,
          aadContext: { ...aadWhisper, sessionId: 'sess-other' },
        }).error,
      ).toBe('DECRYPTION_AUTH_FAILED');

      // 3) 1-bit flip in ciphertext bytes
      const bodyParts = ct.slice(CHAT_PAYLOAD_ENC_PREFIX.length).split(':');
      const rawCtBuf = Buffer.from(bodyParts[2], 'base64');
      rawCtBuf[0] ^= 0x01;
      const flippedCt = `${CHAT_PAYLOAD_ENC_PREFIX}${bodyParts[0]}:${bodyParts[1]}:${rawCtBuf.toString('base64')}`;
      expect(
        decryptChatPayload({ ciphertext: flippedCt, dek, aadContext: aadWhisper }).error,
      ).toBe('DECRYPTION_AUTH_FAILED');

      // 4) 1-bit flip in authTag
      const rawTagBuf = Buffer.from(bodyParts[1], 'hex');
      rawTagBuf[0] ^= 0x80;
      const flippedTag = `${CHAT_PAYLOAD_ENC_PREFIX}${bodyParts[0]}:${rawTagBuf.toString('hex')}:${bodyParts[2]}`;
      expect(
        decryptChatPayload({ ciphertext: flippedTag, dek, aadContext: aadWhisper }).error,
      ).toBe('DECRYPTION_AUTH_FAILED');

      // 5) Invalid format never crashes
      expect(
        decryptChatPayload({ ciphertext: 'plaintext-not-encrypted', dek, aadContext: aadWhisper }),
      ).toEqual({ ok: false, plaintext: '', error: 'INVALID_FORMAT' });

      // 6) Crypto-Shred (null DEK or cryptoShredded=true) returns Vietnamese placeholder without throwing
      expect(
        decryptChatPayload({
          ciphertext: ct,
          dek: null,
          aadContext: aadWhisper,
        }),
      ).toEqual({
        ok: false,
        plaintext: CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
        error: 'CRYPTO_SHREDDED',
      });
      expect(
        decryptChatPayload({
          ciphertext: ct,
          dek,
          aadContext: aadWhisper,
          cryptoShredded: true,
        }),
      ).toEqual({
        ok: false,
        plaintext: CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
        error: 'CRYPTO_SHREDDED',
      });
      expect(CHAT_ENCRYPTED_PREVIEW_PLACEHOLDER_VI).toBe('[Đã mã hóa AES-256]');
    });
  });

  describe('Tamper-Evident HMAC-SHA256 Hash Chain Verification', () => {
    function buildSignedSessionMessages(
      engine: ChatCryptoEngine,
      sessionId: string,
      sessionKeySalt: string,
      plaintexts: Array<{
        id: string;
        seqNo: number;
        senderRole: string;
        visibility: string;
        createdAt: string;
        plaintext: string;
        attachments?: unknown;
      }>,
    ): VerifiableChatChainMessage[] {
      const dek = engine.deriveSessionDek(sessionKeySalt);
      let prevHash: string = CHAT_INTEGRITY_GENESIS_HASH;
      return plaintexts.map((item) => {
        const contentEnc = encryptChatPayload({
          plaintext: item.plaintext,
          dek,
          aadContext: {
            sessionId,
            targetType: 'chat_message',
            recordId: item.id,
            senderRole: item.senderRole,
            visibility: item.visibility,
          },
        });
        const integrityHash = engine.computeMessageIntegrityHash({
          sessionId,
          messageId: item.id,
          prevIntegrityHash: prevHash,
          senderRole: item.senderRole,
          visibility: item.visibility,
          createdAtIso: item.createdAt,
          plaintext: item.plaintext,
          attachments: item.attachments ?? [],
        });
        const row: VerifiableChatChainMessage = {
          id: item.id,
          seqNo: item.seqNo,
          senderRole: item.senderRole,
          visibility: item.visibility,
          createdAt: item.createdAt,
          encryptionVersion: 1,
          contentEnc,
          prevIntegrityHash: prevHash,
          integrityHash,
          attachments: item.attachments ?? [],
        };
        prevHash = integrityHash;
        return row;
      });
    }

    it('produces canonical attachment digests and timestamp-normalized HMAC-SHA256 hashes', () => {
      const d1 = computeAttachmentsDigest([{ b: 2, a: 1, nested: { z: true, m: 'ok' } }]);
      const d2 = computeAttachmentsDigest([{ a: 1, b: 2, nested: { m: 'ok', z: true } }]);
      expect(d1).toBe(d2);
      expect(d1).toMatch(/^[0-9a-f]{64}$/);
      expect(computeAttachmentsDigest(undefined)).toBe(computeAttachmentsDigest([]));
      expect(computeAttachmentsDigest(null)).toBe(computeAttachmentsDigest([]));

      const secret = crypto.randomBytes(32);
      const h1 = computeMessageIntegrityHash({
        integritySecret: secret,
        sessionId: 'sess-1',
        messageId: 'msg-1',
        prevIntegrityHash: CHAT_INTEGRITY_GENESIS_HASH,
        senderRole: 'USER',
        visibility: 'PUBLIC',
        createdAtIso: '2026-12-20T16:00:00.000Z',
        plaintext: 'Xin chào TryVibe',
      });
      const h2 = computeMessageIntegrityHash({
        integritySecret: secret,
        sessionId: 'sess-1',
        messageId: 'msg-1',
        prevIntegrityHash: CHAT_INTEGRITY_GENESIS_HASH,
        senderRole: 'USER',
        visibility: 'PUBLIC',
        createdAtIso: new Date('2026-12-20T16:00:00+00:00'),
        plaintext: 'Xin chào TryVibe',
      });
      expect(h1).toBe(h2);
      expect(h1).toMatch(/^[0-9a-f]{64}$/);
    });

    it('verifies clean chain, detects middle-row deletion, AAD tamper, forged HMAC, tail downgrade, legacy mix & Crypto-Shred', () => {
      const engine = new ChatCryptoEngine({
        env: { NODE_ENV: 'test', VITEST: 'true', VITEST_WORKER_ID: 'chain-spec' },
      });
      const sessionId = 'sess-chain-1';
      const salt = engine.generateSessionKeySalt();
      const rows = buildSignedSessionMessages(engine, sessionId, salt, [
        {
          id: 'm1',
          seqNo: 1,
          senderRole: 'USER',
          visibility: 'PUBLIC',
          createdAt: '2026-12-20T10:00:00.000Z',
          plaintext: 'Chào shop, mình muốn hỏi đơn ORD-2026-001',
        },
        {
          id: 'm2',
          seqNo: 2,
          senderRole: 'AI_ASSISTANT',
          visibility: 'PUBLIC',
          createdAt: '2026-12-20T10:00:05.000Z',
          plaintext: 'Dạ em đang kiểm tra đơn ORD-2026-001 cho chị ạ.',
        },
        {
          id: 'm3',
          seqNo: 3,
          senderRole: 'AI_ASSISTANT',
          visibility: 'INTERNAL_WHISPER',
          createdAt: '2026-12-20T10:00:08.000Z',
          plaintext: 'Internal whisper: đơn đã giao thành công 2 ngày trước.',
        },
      ]);

      // 1) Clean chain passes and conforms to ChatSessionIntegrityAuditDtoSchema
      const okAudit = engine.verifySessionIntegrityChain({
        sessionId,
        sessionCode: 'SF-20261220-0001',
        encryptionVersion: 1,
        sessionKeySalt: salt,
        messages: rows,
      });
      expect(ChatSessionIntegrityAuditDtoSchema.parse(okAudit)).toMatchObject({
        valid: true,
        storageEncrypted: true,
        cryptoShredded: false,
        totalMessages: 3,
        verifiedMessages: 3,
        legacyUnchainedMessages: 0,
        brokenAtMessageId: null,
        brokenAtSeqNo: null,
        reason: ChatIntegrityChainReason.VALID,
      });

      // 2) Middle-row SQL deletion -> CHAIN_LINK_BROKEN at seqNo 3 (m3)
      const deletedMiddle = engine.verifySessionIntegrityChain({
        sessionId,
        encryptionVersion: 1,
        sessionKeySalt: salt,
        messages: [rows[0], rows[2]],
      });
      expect(deletedMiddle).toMatchObject({
        valid: false,
        totalMessages: 2,
        verifiedMessages: 1,
        brokenAtMessageId: 'm3',
        brokenAtSeqNo: 3,
        reason: ChatIntegrityChainReason.CHAIN_LINK_BROKEN,
      });

      // 3) Visibility downgrade tamper on m3 (INTERNAL_WHISPER -> PUBLIC) -> DECRYPTION_AUTH_FAILED
      const downgradedVis = engine.verifySessionIntegrityChain({
        sessionId,
        encryptionVersion: 1,
        sessionKeySalt: salt,
        messages: [rows[0], rows[1], { ...rows[2], visibility: 'PUBLIC' }],
      });
      expect(downgradedVis).toMatchObject({
        valid: false,
        verifiedMessages: 2,
        brokenAtMessageId: 'm3',
        brokenAtSeqNo: 3,
        reason: ChatIntegrityChainReason.DECRYPTION_AUTH_FAILED,
      });

      // 4) Re-encrypted content with valid DEK+AAD but altered plaintext (no HMAC secret) -> HASH_MISMATCH
      const dek = engine.deriveSessionDek(salt);
      const forgedContentEnc = encryptChatPayload({
        plaintext: 'Nội dung đã bị chỉnh sửa trái phép!',
        dek,
        aadContext: {
          sessionId,
          targetType: 'chat_message',
          recordId: 'm2',
          senderRole: 'AI_ASSISTANT',
          visibility: 'PUBLIC',
        },
      });
      const forgedAudit = engine.verifySessionIntegrityChain({
        sessionId,
        encryptionVersion: 1,
        sessionKeySalt: salt,
        messages: [rows[0], { ...rows[1], contentEnc: forgedContentEnc }, rows[2]],
      });
      expect(forgedAudit).toMatchObject({
        valid: false,
        verifiedMessages: 1,
        brokenAtMessageId: 'm2',
        brokenAtSeqNo: 2,
        reason: ChatIntegrityChainReason.HASH_MISMATCH,
      });

      // 5) Tail downgrade attack (stripping encryption/hash on a trailing row after chained rows)
      const tailStripped = engine.verifySessionIntegrityChain({
        sessionId,
        encryptionVersion: 1,
        sessionKeySalt: salt,
        messages: [
          rows[0],
          rows[1],
          {
            id: 'm3',
            seqNo: 3,
            senderRole: 'AI_ASSISTANT',
            visibility: 'INTERNAL_WHISPER',
            createdAt: '2026-12-20T10:00:08.000Z',
            encryptionVersion: 0,
            contentEnc: null,
            prevIntegrityHash: null,
            integrityHash: null,
          },
        ],
      });
      expect(tailStripped).toMatchObject({
        valid: false,
        brokenAtMessageId: 'm3',
        brokenAtSeqNo: 3,
        reason: ChatIntegrityChainReason.CHAIN_LINK_BROKEN,
      });

      // 6) Mixed legacy unchained prefix + chained suffix
      const mixedAudit = engine.verifySessionIntegrityChain({
        sessionId,
        encryptionVersion: 1,
        sessionKeySalt: salt,
        messages: [
          {
            id: 'legacy-0',
            seqNo: 0,
            senderRole: 'USER',
            visibility: 'PUBLIC',
            createdAt: '2026-12-19T10:00:00.000Z',
            encryptionVersion: 0,
            contentEnc: null,
            prevIntegrityHash: null,
            integrityHash: null,
          },
          ...rows,
        ],
      });
      expect(mixedAudit).toMatchObject({
        valid: true,
        totalMessages: 4,
        verifiedMessages: 3,
        legacyUnchainedMessages: 1,
        reason: ChatIntegrityChainReason.VALID,
      });

      // 7) Crypto-Shredded session returns CRYPTO_SHREDDED cleanly (never crashes)
      const shreddedAudit = verifySessionIntegrityChain({
        sessionId,
        sessionCode: 'SF-20261220-0001',
        encryptionVersion: 1,
        sessionKeySalt: null,
        cryptoShredded: true,
        cryptoShreddedAt: '2026-12-20T12:00:00.000Z',
        masterKey: engine.getMasterKey(),
        integritySecret: engine.integritySecret,
        messages: rows,
      });
      expect(ChatSessionIntegrityAuditDtoSchema.parse(shreddedAudit)).toMatchObject({
        valid: false,
        cryptoShredded: true,
        cryptoShreddedAt: '2026-12-20T12:00:00.000Z',
        verifiedMessages: 0,
        totalMessages: 3,
        reason: ChatIntegrityChainReason.CRYPTO_SHREDDED,
      });
    });
  });

  describe('HMAC-SHA256 Searchable Blind Index (Vietnamese, Codes, Phones, Emails)', () => {
    const blindSecret = crypto.randomBytes(32);

    it('matches accented and unaccented Vietnamese phrases bidirectionally without storing plaintext', () => {
      expect(normalizeVietnameseForBlindIndex('Đầm Sơ Mi Lụa Hoàn Tiền')).toBe(
        'dam so mi lua hoan tien',
      );

      const accentedMessage =
        'Khách yêu cầu hoàn tiền đơn ORD-2026-001 vì áo sơ mi lụa trắng bị lỗi đường may.';
      const unaccentedMessage =
        'Khach yeu cau hoan tien don ORD2026001 vi ao so mi lua trang bi loi duong may.';

      const tokensAccented = extractBlindIndexTokens(accentedMessage);
      expect(tokensAccented).toContain('ord-2026-001');
      expect(tokensAccented).toContain('ord2026001');
      expect(tokensAccented).toContain('hoan');
      expect(tokensAccented).toContain('hoàn');
      expect(tokensAccented).toContain('tien');
      expect(tokensAccented).toContain('tiền');
      expect(tokensAccented).toContain('lua');
      expect(tokensAccented).toContain('lụa');

      const hashesAccented = buildBlindSearchHashes(accentedMessage, blindSecret);
      const hashesUnaccented = buildBlindSearchHashes(unaccentedMessage, blindSecret);

      // Every hash is 32-char lowercase hex and exposes zero plaintext
      for (const h of hashesAccented) {
        expect(h).toMatch(/^[0-9a-f]{32}$/);
      }
      expect(hashesAccented.join(',')).not.toContain('ord');
      expect(hashesAccented.join(',')).not.toContain('hoan');

      // Accented AND unaccented queries match BOTH accented and unaccented indexed messages
      const queries = [
        'hoàn tiền',
        'hoan tien',
        'sơ mi lụa',
        'so mi lua',
        'ORD-2026-001',
        'ORD2026001',
        '#ORD-2026-001',
        'hoàn tiền ORD-2026-001',
      ];

      for (const q of queries) {
        const qHashes = buildSearchQueryBlindHashes(q, blindSecret);
        expect(qHashes.length).toBeGreaterThan(0);
        expect(isSubset(qHashes, hashesAccented)).toBe(true);
        expect(isSubset(qHashes, hashesUnaccented)).toBe(true);
      }

      // Different blindIndexSecret yields completely non-overlapping hashes
      const otherSecret = crypto.randomBytes(32);
      const wrongSecretQuery = buildSearchQueryBlindHashes('hoàn tiền', otherSecret);
      expect(isSubset(wrongSecretQuery, hashesAccented)).toBe(false);
    });

    it('indexes business codes, e-invoices, emails, VN phones + last-4, ignores REDACTED markers & never truncates codes', () => {
      const longNoise = Array.from({ length: 65 }, (_, i) => `tukhoa${i + 10}`).join(' ');
      const richText = [
        longNoise,
        'Phiên SF-20261220-0088 và ADM-20261220-0002,',
        'đơn đổi size ORD-EX-2026-0042, biên lai BL-2026-0099, giao dịch TX-2026-7788,',
        'hóa đơn điện tử 1C26TTR00001234, mã chuyển khoản FT261217000999,',
        'email linh.tran@tryvibe.vn, SĐT +84 901 234 567, [REDACTED_EMAIL] [REDACTED_PHONE].',
      ].join(' ');

      // Even with maxTokens=48 and 65 noise words BEFORE the codes, every business identifier survives!
      const hashes = buildBlindSearchHashes(richText, blindSecret, 48);
      expect(hashes.length).toBeLessThanOrEqual(48);

      const expectedMatches = [
        'SF-20261220-0088',
        'SF202612200088',
        'ADM-20261220-0002',
        'ORD-EX-2026-0042',
        'ORDEX20260042',
        'BL-2026-0099',
        'BL20260099',
        'TX-2026-7788',
        '1C26TTR00001234',
        'FT261217000999',
        'linh.tran@tryvibe.vn',
        '0901234567',
        '+84 901 234 567',
        '0901.234.567',
        '4567',
        'tel4:4567',
      ];
      for (const query of expectedMatches) {
        const qHashes = buildSearchQueryBlindHashes(query, blindSecret);
        expect(isSubset(qHashes, hashes)).toBe(true);
      }

      // Redacted placeholders do NOT pollute the blind index
      expect(isSubset(buildSearchQueryBlindHashes('redacted', blindSecret), hashes)).toBe(false);
      expect(isSubset(buildSearchQueryBlindHashes('phone', blindSecret), hashes)).toBe(false);

      // Normal English words like "order", "black", "polo", "admin" are NOT misclassified as business codes
      expect(extractBlindIndexQueryTokens('black polo order admin')).toEqual([
        'black',
        'polo',
        'order',
        'admin',
      ]);

      // Merging caps cleanly without duplicates and prioritizes incoming/newer hashes over oldest tokens
      const merged = mergeBlindSearchHashes(['aaa', 'bbb'], ['bbb', 'ccc', 'ddd'], 3);
      expect(merged).toEqual(['bbb', 'ccc', 'ddd']);

      // Turn 4+ order codes evict oldest early-turn filler tokens instead of being dropped at 160 hashes
      const fullEarlySession = Array.from({ length: 160 }, (_, idx) => `early_tok_${idx}`);
      const turn5OrderHashes = buildBlindSearchHashes('Kiểm tra đơn ORD-2026-998877 RMA-2026-0055', blindSecret);
      const afterTurn5 = mergeBlindSearchHashes(fullEarlySession, turn5OrderHashes, 160);
      expect(afterTurn5).toHaveLength(160);
      expect(isSubset(buildSearchQueryBlindHashes('ORD-2026-998877', blindSecret), afterTurn5)).toBe(true);
      expect(isSubset(buildSearchQueryBlindHashes('RMA-2026-0055', blindSecret), afterTurn5)).toBe(true);
      expect(afterTurn5).not.toContain('early_tok_0');
    });
  });
});
