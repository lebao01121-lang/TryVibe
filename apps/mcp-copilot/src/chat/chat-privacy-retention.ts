import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from 'node:crypto';
import {
  CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
  CHAT_INTEGRITY_GENESIS_HASH,
  ChatCryptoEngine,
  hashBlindIndexToken,
  type VerifiableChatChainMessage,
} from '@atelier/ai-harness';
import {
  ChatMessageVisibility,
  ChatProofViewLevel,
  ChatSenderType,
  ChatSessionDekStatus,
  ErrorCode,
  OmnichannelPlatform,
  Role,
  WhisperAssistMetadataSchema,
  toIso,
  toIsoNullable as toNullableIso,
  type ChatSessionIntegrityAuditDto,
  type WhisperAssistMetadata,
} from '@atelier/contracts';
import { extractHighSpecificityIdentityMaterials } from '../fraud-ring-and-dossier.service.js';
import { canonicalizeOmnichannelBankAccountTokens } from '../omnichannel-identity.service.js';
import type { RagVectorDbClient } from '../rag-service.js';
import {
  parseJsonValue,
  parsePgTextArray as parseTextArray,
} from '../shared/bff-order-stock-hydrator.js';
import {
  CHAT_INTEGRITY_DECRYPT_ERROR_VI,
  ChatSessionError,
  DEFAULT_SESSION_TITLE,
  ENCRYPTED_TITLE_PLACEHOLDER_VI,
  ENCRYPTION_PREFIX,
  ENCRYPTION_PREFIX_V2,
  MAX_MESSAGE_BLIND_INDEX_HASHES,
  MAX_SESSION_BLIND_INDEX_HASHES,
  PII_RETENTION_MS,
  RETENTION_BATCH_SIZE,
  WRAPPED_DEK_PREFIX,
  type BackfillLegacyPlaintextChatsResult,
  type MessageDbRow,
  type SessionCryptoContext,
  type SessionDbRow,
  type SessionDekDbRow,
} from './chat-row-mappers.js';
import { SHREDDED_ATTACHMENT_OBJECT_KEY } from './receipt-and-image-forensics.js';

export function deriveAes256Key(secret: string): Buffer {
  const normalized = typeof secret === 'string' ? secret.trim() : '';
  if (!normalized) {
    throw new Error(
      'FATAL [mcp-copilot]: Missing encryption secret for deriveAes256Key (hardcoded fallback removed).',
    );
  }
  return createHash('sha256').update(normalized, 'utf8').digest();
}

export function buildRawPiiAad(sessionId: string, messageId: string): Buffer {
  return Buffer.from(`${sessionId}|raw_pii|${messageId}`, 'utf8');
}

function encryptBufferWithKey(
  plainBuf: Buffer,
  key: Buffer,
  prefix: string,
  aad?: Buffer,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  if (aad) {
    cipher.setAAD(aad);
  }
  const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${prefix}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptBufferWithKey(
  encryptedRef: string | null | undefined,
  key: Buffer,
  prefix: string,
  aad?: Buffer,
): Buffer | null {
  if (!encryptedRef || !encryptedRef.startsWith(prefix)) {
    return null;
  }
  try {
    const rest = encryptedRef.slice(prefix.length);
    const parts = rest.split(':');
    if (parts.length !== 3) return null;
    const [ivHex, tagHex, dataHex] = parts;
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(tagHex, 'hex');
    const data = Buffer.from(dataHex, 'hex');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    if (aad) {
      decipher.setAAD(aad);
    }
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    return null;
  }
}

export function encryptPiiContent(plainText: string, secret: string): string {
  const key = deriveAes256Key(secret);
  return encryptBufferWithKey(Buffer.from(plainText, 'utf8'), key, ENCRYPTION_PREFIX);
}

export function decryptPiiContent(
  encryptedRef: string | null | undefined,
  secret: string,
): string | null {
  const key = deriveAes256Key(secret);
  const buf = decryptBufferWithKey(encryptedRef, key, ENCRYPTION_PREFIX);
  return buf ? buf.toString('utf8') : null;
}

export function wrapSessionDek(dek: Buffer, kekSecret: string): string {
  const kek = deriveAes256Key(kekSecret);
  return encryptBufferWithKey(dek, kek, WRAPPED_DEK_PREFIX);
}

export function unwrapSessionDek(
  wrappedDek: string | null | undefined,
  kekSecret: string,
): Buffer | null {
  const kek = deriveAes256Key(kekSecret);
  const dek = decryptBufferWithKey(wrappedDek, kek, WRAPPED_DEK_PREFIX);
  return dek && dek.length === 32 ? dek : null;
}

export function encryptPiiContentV2(
  plainText: string,
  sessionDek: Buffer,
  aad?: Buffer,
): string {
  return encryptBufferWithKey(
    Buffer.from(plainText, 'utf8'),
    sessionDek,
    ENCRYPTION_PREFIX_V2,
    aad,
  );
}

export function decryptPiiContentV2(
  encryptedRef: string | null | undefined,
  sessionDek: Buffer | null | undefined,
  aad?: Buffer,
): string | null {
  if (!sessionDek || sessionDek.length !== 32) {
    return null;
  }
  const buf = decryptBufferWithKey(encryptedRef, sessionDek, ENCRYPTION_PREFIX_V2, aad);
  return buf ? buf.toString('utf8') : null;
}

export function resolveSessionCryptoContext(
  cryptoEngine: ChatCryptoEngine,
  row: {
    session_key_salt?: string | null;
    crypto_shredded_at?: string | Date | null;
    dek_shredded_at?: string | Date | null;
    dek_status?: string | null;
  },
): SessionCryptoContext {
  const cryptoShredded = Boolean(
    row.crypto_shredded_at ||
      row.dek_shredded_at ||
      row.dek_status === ChatSessionDekStatus.SHREDDED,
  );
  const sessionKeySalt =
    !cryptoShredded && typeof row.session_key_salt === 'string' && row.session_key_salt.trim()
      ? row.session_key_salt.trim()
      : null;
  let dek: Buffer | null = null;
  if (sessionKeySalt) {
    try {
      dek = cryptoEngine.deriveSessionDek(sessionKeySalt);
    } catch {
      dek = null;
    }
  }
  return {
    sessionKeySalt,
    cryptoShredded,
    dek,
  };
}

export function decryptMessageContentOnRam(
  cryptoEngine: ChatCryptoEngine,
  row: Pick<
    MessageDbRow,
    | 'id'
    | 'session_id'
    | 'sender_type'
    | 'visibility'
    | 'content_redacted'
    | 'content_enc'
    | 'encryption_version'
  >,
  sessionCrypto: SessionCryptoContext,
): string {
  if (sessionCrypto.cryptoShredded) {
    return CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI;
  }
  const encVer = Number(row.encryption_version ?? 0);
  if (typeof row.content_enc === 'string' && row.content_enc.length > 0) {
    if (!sessionCrypto.dek) {
      return CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI;
    }
    const normalizedVisibility =
      String(row.visibility ?? '').trim().toUpperCase() ===
      ChatMessageVisibility.INTERNAL_WHISPER
        ? ChatMessageVisibility.INTERNAL_WHISPER
        : ChatMessageVisibility.PUBLIC;
    const decrypted = cryptoEngine.decryptPayload({
      ciphertext: row.content_enc,
      dek: sessionCrypto.dek,
      aadContext: {
        sessionId: String(row.session_id),
        targetType: 'chat_message',
        recordId: String(row.id),
        senderRole: String(row.sender_type),
        visibility: normalizedVisibility,
      },
      cryptoShredded: false,
    });
    if (decrypted.ok) {
      return decrypted.plaintext;
    }
    return decrypted.error === 'CRYPTO_SHREDDED'
      ? CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI
      : CHAT_INTEGRITY_DECRYPT_ERROR_VI;
  }
  if (encVer === 0) {
    return String(row.content_redacted ?? '');
  }
  return String(row.content_redacted ?? '');
}

export function decryptWhisperMetadataOnRam(
  cryptoEngine: ChatCryptoEngine,
  row: Pick<
    MessageDbRow,
    | 'id'
    | 'session_id'
    | 'sender_type'
    | 'visibility'
    | 'whisper_metadata_jsonb'
    | 'whisper_metadata_enc'
    | 'encryption_version'
  >,
  sessionCrypto: SessionCryptoContext,
  includeInternalWhispers: boolean,
): WhisperAssistMetadata | null {
  if (!includeInternalWhispers || sessionCrypto.cryptoShredded) {
    return null;
  }
  const normalizedVisibility =
    String(row.visibility ?? '').trim().toUpperCase() ===
    ChatMessageVisibility.INTERNAL_WHISPER
      ? ChatMessageVisibility.INTERNAL_WHISPER
      : ChatMessageVisibility.PUBLIC;

  if (
    typeof row.whisper_metadata_enc === 'string' &&
    row.whisper_metadata_enc.length > 0
  ) {
    if (!sessionCrypto.dek) {
      return null;
    }
    const decrypted = cryptoEngine.decryptPayload({
      ciphertext: row.whisper_metadata_enc,
      dek: sessionCrypto.dek,
      aadContext: {
        sessionId: String(row.session_id),
        targetType: 'whisper_meta',
        recordId: String(row.id),
        senderRole: String(row.sender_type),
        visibility: normalizedVisibility,
      },
      cryptoShredded: false,
    });
    if (!decrypted.ok || !decrypted.plaintext) {
      return null;
    }
    try {
      const parsedJson: unknown = JSON.parse(decrypted.plaintext);
      const validated = WhisperAssistMetadataSchema.safeParse(parsedJson);
      return validated.success ? validated.data : null;
    } catch {
      return null;
    }
  }

  if (
    row.whisper_metadata_jsonb !== null &&
    row.whisper_metadata_jsonb !== undefined
  ) {
    const parsed = parseJsonValue<unknown>(row.whisper_metadata_jsonb, null);
    if (parsed && typeof parsed === 'object' && Object.keys(parsed as object).length > 0) {
      const validated = WhisperAssistMetadataSchema.safeParse(parsed);
      return validated.success ? validated.data : null;
    }
  }
  return null;
}

export function encryptSessionTitleForStorage(
  cryptoEngine: ChatCryptoEngine,
  sessionId: string,
  cleanTitle: string,
  dek: Buffer | null,
): { titleOnDisk: string; titleEnc: string | null } {
  const trimmed = cleanTitle.trim();
  if (!trimmed || trimmed === DEFAULT_SESSION_TITLE) {
    return { titleOnDisk: DEFAULT_SESSION_TITLE, titleEnc: null };
  }
  if (!dek) {
    return { titleOnDisk: trimmed, titleEnc: null };
  }
  const titleEnc = cryptoEngine.encryptPayload({
    plaintext: trimmed,
    dek,
    aadContext: {
      sessionId,
      targetType: 'session_title',
      recordId: sessionId,
      senderRole: 'SYSTEM',
      visibility: ChatMessageVisibility.PUBLIC,
    },
  });
  return {
    titleOnDisk: ENCRYPTED_TITLE_PLACEHOLDER_VI,
    titleEnc,
  };
}

export function encryptSessionPreviewForStorage(
  cryptoEngine: ChatCryptoEngine,
  sessionId: string,
  previewPlaintext: string,
  dek: Buffer | null,
): string | null {
  if (!dek) {
    return null;
  }
  return cryptoEngine.encryptPayload({
    plaintext: previewPlaintext.slice(0, 1000),
    dek,
    aadContext: {
      sessionId,
      targetType: 'session_preview',
      recordId: sessionId,
      senderRole: 'SYSTEM',
      visibility: ChatMessageVisibility.PUBLIC,
    },
  });
}

export async function appendSessionBlindHashesTx(
  cryptoEngine: ChatCryptoEngine,
  tx: Pick<RagVectorDbClient, 'query'>,
  sessionId: string,
  extraText: string | null | undefined,
): Promise<void> {
  const clean = extraText?.trim();
  if (!clean) return;
  const additions = cryptoEngine.buildBlindSearchHashes(
    clean,
    MAX_MESSAGE_BLIND_INDEX_HASHES,
  );
  if (additions.length === 0) return;
  const curRes = await tx.query<{
    session_blind_hashes: string[] | string | null;
    crypto_shredded_at: string | Date | null;
    dek_shredded_at: string | Date | null;
  }>(
    `SELECT session_blind_hashes, crypto_shredded_at, dek_shredded_at
     FROM chat_sessions
     WHERE id = $1`,
    [sessionId],
  );
  const row = curRes.rows[0];
  if (!row || row.crypto_shredded_at || row.dek_shredded_at) {
    return;
  }
  const merged = cryptoEngine.mergeBlindSearchHashes(
    parseTextArray(row.session_blind_hashes),
    additions,
    MAX_SESSION_BLIND_INDEX_HASHES,
  );
  await tx.query(
    `UPDATE chat_sessions SET session_blind_hashes = $2::text[] WHERE id = $1`,
    [sessionId, merged],
  );
}

export async function recomputeIntegrityChainFromSeqTx(
  cryptoEngine: ChatCryptoEngine,
  tx: Pick<RagVectorDbClient, 'query'>,
  sessionId: string,
  fromSeqNo: number,
): Promise<void> {
  const sessRes = await tx.query<{
    session_key_salt: string | null;
    crypto_shredded_at: string | Date | null;
    dek_shredded_at: string | Date | null;
  }>(
    `SELECT session_key_salt, crypto_shredded_at, dek_shredded_at
     FROM chat_sessions
     WHERE id = $1
     FOR UPDATE`,
    [sessionId],
  );
  const sess = sessRes.rows[0];
  if (!sess || sess.crypto_shredded_at || sess.dek_shredded_at || !sess.session_key_salt) {
    return;
  }
  const sessionCrypto = resolveSessionCryptoContext(cryptoEngine, sess);
  if (!sessionCrypto.dek) {
    return;
  }

  const prevRes = await tx.query<{ integrity_hash: string | null }>(
    `SELECT integrity_hash
     FROM chat_messages
     WHERE session_id = $1
       AND seq_no < $2
       AND integrity_hash IS NOT NULL
     ORDER BY seq_no DESC
     LIMIT 1`,
    [sessionId, fromSeqNo],
  );
  let prevHash = prevRes.rows[0]?.integrity_hash || CHAT_INTEGRITY_GENESIS_HASH;

  const msgsRes = await tx.query<
    Pick<
      MessageDbRow,
      | 'id'
      | 'session_id'
      | 'seq_no'
      | 'sender_type'
      | 'visibility'
      | 'content_redacted'
      | 'content_enc'
      | 'encryption_version'
      | 'attachments_jsonb'
      | 'created_at'
    >
  >(
    `SELECT id, session_id, seq_no, sender_type, visibility,
            content_redacted, content_enc, encryption_version,
            attachments_jsonb, created_at
     FROM chat_messages
     WHERE session_id = $1
       AND seq_no >= $2
       AND COALESCE(encryption_version, 0) >= 1
     ORDER BY seq_no ASC`,
    [sessionId, fromSeqNo],
  );

  for (const m of msgsRes.rows) {
    const visibility =
      String(m.visibility ?? '').trim().toUpperCase() ===
      ChatMessageVisibility.INTERNAL_WHISPER
        ? ChatMessageVisibility.INTERNAL_WHISPER
        : ChatMessageVisibility.PUBLIC;
    const plaintext = decryptMessageContentOnRam(cryptoEngine, m, sessionCrypto);
    const nextHash = cryptoEngine.computeMessageIntegrityHash({
      sessionId,
      messageId: String(m.id),
      prevIntegrityHash: prevHash,
      senderRole: String(m.sender_type),
      visibility,
      createdAtIso: toIso(m.created_at),
      plaintext,
      attachments: parseJsonValue<unknown[]>(m.attachments_jsonb, []),
    });
    await tx.query(
      `UPDATE chat_messages
       SET prev_integrity_hash = $2,
           integrity_hash = $3
       WHERE id = $1`,
      [m.id, prevHash, nextHash],
    );
    prevHash = nextHash;
  }
}

export function buildOmnichannelHighSpecificitySessionHashes(
  blindIndexSecret: Buffer,
  params: {
    texts?: readonly (string | null | undefined)[];
    structuredJsonPayloads?: readonly unknown[];
    sourcePlatform?: OmnichannelPlatform;
    externalThreadId?: string | null;
  },
): string[] {
  const hashes: string[] = [];
  const seen = new Set<string>();
  const add = (h: string) => {
    const clean = h.trim().toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      hashes.push(clean);
    }
  };
  const hmac64 = (domainedPayload: string): string =>
    createHmac('sha256', blindIndexSecret)
      .update(domainedPayload, 'utf8')
      .digest('hex');

  if (params.sourcePlatform && params.externalThreadId?.trim()) {
    const cleanThread = params.externalThreadId.trim();
    const senderHash = hmac64(
      `tryvibe:omnichannel:sender:v1:${params.sourcePlatform}:${cleanThread}`,
    );
    add(`cci_sender:${senderHash}`);
  }

  const materials = extractHighSpecificityIdentityMaterials({
    texts: params.texts,
    structuredJsonPayloads: params.structuredJsonPayloads,
  });

  for (const e164 of materials.phones) {
    const localZero = e164.startsWith('+84') ? `0${e164.slice(3)}` : e164;
    add(hmac64(`tryvibe:omnichannel:identity:v1:phone:${e164}`));
    add(hashBlindIndexToken(e164, blindIndexSecret));
    add(hashBlindIndexToken(localZero, blindIndexSecret));
  }

  for (const email of materials.emails) {
    add(hmac64(`tryvibe:omnichannel:identity:v1:email:${email}`));
    add(hashBlindIndexToken(email, blindIndexSecret));
  }

  for (const bankDigits of materials.bankAccounts) {
    for (const tok of canonicalizeOmnichannelBankAccountTokens(bankDigits)) {
      add(hmac64(`tryvibe:omnichannel:identity:v1:${tok}`));
    }
    add(hashBlindIndexToken(bankDigits, blindIndexSecret));
  }

  return hashes;
}

export async function scrubAuxiliaryPiiTablesTx(
  tx: Pick<RagVectorDbClient, 'query'>,
  sessionIds: readonly string[],
  purgeObjectKeys: boolean,
): Promise<void> {
  if (sessionIds.length === 0) return;
  const placeholders = sessionIds.map((_, idx) => `$${idx + 1}`).join(', ');

  if (purgeObjectKeys) {
    await tx.query(
      `UPDATE chat_receipt_attachments
       SET minio_object_key = $${sessionIds.length + 1},
           original_private_object_key = NULL,
           original_private_bucket = NULL,
           redacted_url = NULL,
           view_level = 'LEGACY_REDACTED_ONLY',
           order_code = NULL,
           ocr_extracted_jsonb = '{}'::jsonb,
           receipt_extraction_jsonb = NULL,
           erp_receipt_cross_check_jsonb = NULL,
           verified_order_context_json = NULL
       WHERE session_id IN (${placeholders})`,
      [...sessionIds, SHREDDED_ATTACHMENT_OBJECT_KEY],
    );

    const msgWithAttRes = await tx.query<{ id: string; attachments_jsonb: unknown }>(
      `SELECT id, attachments_jsonb
       FROM chat_messages
       WHERE session_id IN (${placeholders})
         AND attachments_jsonb IS NOT NULL`,
      [...sessionIds],
    );
    for (const msgRow of msgWithAttRes.rows) {
      const parsedList = parseJsonValue<unknown[]>(msgRow.attachments_jsonb, []);
      if (!Array.isArray(parsedList) || parsedList.length === 0) continue;
      const scrubbedList = parsedList.map((entry) => {
        if (!entry || typeof entry !== 'object') return entry;
        return {
          ...(entry as Record<string, unknown>),
          imageUrl: '',
          redactedUrl: '',
          viewLevel: ChatProofViewLevel.LEGACY_REDACTED_ONLY,
          originalPrivateObjectKey: null,
          originalPrivateBucket: null,
          originalImageUrl: null,
          hasOriginalProof: false,
          hasOriginalForSuperAdmin: false,
        };
      });
      await tx.query(
        `UPDATE chat_messages SET attachments_jsonb = $2::jsonb WHERE id = $1`,
        [msgRow.id, JSON.stringify(scrubbedList)],
      );
    }
  } else {
    await tx.query(
      `UPDATE chat_receipt_attachments
       SET order_code = NULL,
           ocr_extracted_jsonb = '{}'::jsonb,
           receipt_extraction_jsonb = NULL,
           erp_receipt_cross_check_jsonb = NULL,
           verified_order_context_json = NULL
       WHERE session_id IN (${placeholders})`,
      [...sessionIds],
    );
  }

  const dossierRes = await tx.query<{ id: string; dossier_jsonb: unknown }>(
    `SELECT id, dossier_jsonb
     FROM chat_dispute_dossiers
     WHERE session_id IN (${placeholders})`,
    [...sessionIds],
  );
  for (const row of dossierRes.rows) {
    const rawDossier = parseJsonValue<Record<string, unknown>>(row.dossier_jsonb, {});
    const rawEntries = Array.isArray(rawDossier.transcriptEntries)
      ? rawDossier.transcriptEntries
      : [];
    const scrubbedDossier = {
      ...rawDossier,
      orderCode: null,
      externalOrderSn: null,
      trackingCode: null,
      cryptoShredded: true,
      transcriptEntries: rawEntries.map((entry) =>
        entry && typeof entry === 'object'
          ? {
              ...(entry as Record<string, unknown>),
              contentRedacted: CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
            }
          : entry,
      ),
    };
    await tx.query(
      `UPDATE chat_dispute_dossiers
       SET order_code = NULL,
           external_order_sn = NULL,
           dossier_jsonb = $2::jsonb
       WHERE id = $1`,
      [row.id, JSON.stringify(scrubbedDossier)],
    );
  }
}

export async function executeUnmaskSessionPii(params: {
  db: RagVectorDbClient;
  cryptoEngine: ChatCryptoEngine;
  piiEncryptionSecret: string;
  sessionId: string;
  existing: SessionDbRow | null;
  input: {
    actorId: string;
    actorRoles: readonly string[];
    mfaVerified: boolean;
    auditLogId: string;
    reason: string;
    messageIds?: readonly string[];
  };
}): Promise<{
  sessionId: string;
  auditLogId: string;
  reason: string;
  unmaskedAt: string;
  messages: Array<{
    id: string;
    seqNo: number;
    senderType: ChatSenderType;
    contentRedacted: string;
    contentUnmasked: string | null;
    anonymized: boolean;
    piiMaskedTypes: string[];
    createdAt: string;
  }>;
}> {
  const { db, cryptoEngine, piiEncryptionSecret, sessionId, existing, input } = params;
  const normalizedRoles = input.actorRoles.map((r) => String(r).toUpperCase());
  if (!normalizedRoles.includes(Role.SUPER_ADMIN)) {
    throw new ChatSessionError(
      403,
      ErrorCode.FORBIDDEN,
      'Chỉ SUPER_ADMIN mới được phép giải che PII phiên trò chuyện.',
    );
  }
  if (!input.mfaVerified) {
    throw new ChatSessionError(
      403,
      ErrorCode.FORBIDDEN,
      'Giải che PII bắt buộc xác thực 2FA (mfaVerified === true).',
    );
  }
  if (!input.auditLogId || !input.auditLogId.trim()) {
    throw new ChatSessionError(
      403,
      ErrorCode.FORBIDDEN,
      'Thiếu auditLogId xác nhận ghi nhật ký giải che PII.',
    );
  }

  if (!existing) {
    throw new ChatSessionError(
      404,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy phiên trò chuyện "${sessionId}".`,
    );
  }

  const [res, dekRes] = await Promise.all([
    db.query<MessageDbRow>(
      `SELECT * FROM chat_messages
       WHERE session_id = $1
       ORDER BY seq_no ASC`,
      [sessionId],
    ),
    db.query<SessionDekDbRow>(
      `SELECT * FROM chat_session_deks
       WHERE session_id = $1`,
      [sessionId],
    ),
  ]);

  const dekRow = dekRes.rows[0] ?? null;
  const isShredded =
    Boolean(existing.crypto_shredded_at) ||
    Boolean(existing.dek_shredded_at) ||
    dekRow?.status === ChatSessionDekStatus.SHREDDED ||
    (dekRow !== null && !dekRow.wrapped_dek);
  const sessionDek =
    !isShredded && dekRow?.wrapped_dek
      ? unwrapSessionDek(dekRow.wrapped_dek, piiEncryptionSecret)
      : null;
  const storageCrypto = resolveSessionCryptoContext(cryptoEngine, {
    session_key_salt: existing.session_key_salt,
    crypto_shredded_at: isShredded
      ? existing.crypto_shredded_at ?? existing.dek_shredded_at ?? new Date().toISOString()
      : null,
    dek_shredded_at: existing.dek_shredded_at,
    dek_status: dekRow?.status ?? existing.dek_status,
  });

  const filterIds =
    Array.isArray(input.messageIds) && input.messageIds.length > 0
      ? new Set(input.messageIds)
      : null;

  const messages = res.rows
    .filter((r) => (!filterIds ? true : filterIds.has(String(r.id))))
    .map((r) => {
      const msgId = String(r.id);
      const ref = r.content_encrypted_ref;
      const piiMaskedTypes = parseJsonValue<string[]>(r.pii_masked_types_jsonb, []);
      const contentRedactedOnRam = isShredded
        ? CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI
        : decryptMessageContentOnRam(cryptoEngine, r, storageCrypto);
      const baseAnonymized = isShredded || Boolean(existing.anonymized_at);
      let decrypted: string | null = null;
      if (!baseAnonymized) {
        if (ref) {
          if (ref.startsWith(ENCRYPTION_PREFIX_V2)) {
            decrypted =
              decryptPiiContentV2(
                ref,
                storageCrypto.dek,
                buildRawPiiAad(sessionId, msgId),
              ) ?? decryptPiiContentV2(ref, sessionDek);
          } else {
            decrypted = decryptPiiContent(ref, piiEncryptionSecret);
          }
        } else if (
          r.content_enc &&
          storageCrypto.dek &&
          piiMaskedTypes.length === 0 &&
          String(r.sender_type) !== ChatSenderType.SYSTEM
        ) {
          decrypted = contentRedactedOnRam;
        }
      }
      const anonymized = baseAnonymized || decrypted === null;
      return {
        id: msgId,
        seqNo: Number(r.seq_no),
        senderType: String(r.sender_type) as ChatSenderType,
        contentRedacted: contentRedactedOnRam,
        contentUnmasked: anonymized ? null : decrypted,
        anonymized,
        piiMaskedTypes,
        createdAt: toIso(r.created_at),
      };
    });

  return {
    sessionId,
    auditLogId: input.auditLogId.trim(),
    reason: input.reason.trim(),
    unmaskedAt: new Date().toISOString(),
    messages,
  };
}

export async function executeShredSessionPiiDekUnlocked(params: {
  db: RagVectorDbClient;
  sessionId: string;
  existing: SessionDbRow | null;
  input: {
    actorId: string;
    actorRoles: readonly string[];
    mfaVerified: boolean;
    auditLogId: string;
    reason: string;
    purgeReceiptImages?: boolean;
  };
}): Promise<{
  sessionId: string;
  shredded: true;
  dekStatus: 'SHREDDED';
  shreddedAt: string;
  auditLogId: string;
  purgedAttachmentCount: number;
  attachmentObjectKeys: string[];
  originalPrivateObjectKeys: string[];
}> {
  const { db, sessionId, existing, input } = params;
  const normalizedRoles = input.actorRoles.map((r) => String(r).toUpperCase());
  if (!normalizedRoles.includes(Role.SUPER_ADMIN)) {
    throw new ChatSessionError(
      403,
      ErrorCode.FORBIDDEN,
      'Chỉ SUPER_ADMIN mới được phép hủy khóa PII (Crypto-Shredding).',
    );
  }
  if (!input.mfaVerified) {
    throw new ChatSessionError(
      403,
      ErrorCode.FORBIDDEN,
      'Hủy khóa PII (Crypto-Shredding) bắt buộc xác thực 2FA (mfaVerified === true).',
    );
  }
  if (!input.auditLogId || !input.auditLogId.trim()) {
    throw new ChatSessionError(
      403,
      ErrorCode.FORBIDDEN,
      'Thiếu auditLogId xác nhận ghi nhật ký hủy khóa PII.',
    );
  }
  if (!input.reason || input.reason.trim().length < 5) {
    throw new ChatSessionError(
      400,
      ErrorCode.VALIDATION_ERROR,
      'Lý do hủy khóa PII phải tối thiểu 5 ký tự.',
    );
  }

  if (!existing) {
    throw new ChatSessionError(
      404,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy phiên trò chuyện "${sessionId}".`,
    );
  }

  const nowIso = new Date().toISOString();
  const {
    effectiveShreddedAt,
    attachmentObjectKeys,
    originalPrivateObjectKeys,
    purgedAttachmentCount,
  } = await db.transaction(async (tx) => {
    const dekRes = await tx.query<{ shredded_at: string | Date | null }>(
      `INSERT INTO chat_session_deks (
         session_id, wrapped_dek, key_version, status, created_at, shredded_at, shredded_by, shred_reason
       )
       VALUES ($1, NULL, 1, 'SHREDDED', NOW(), $2::timestamptz, $3, $4)
       ON CONFLICT (session_id) DO UPDATE
       SET wrapped_dek = NULL,
           status = 'SHREDDED',
           shredded_at = COALESCE(chat_session_deks.shredded_at, $2::timestamptz),
           shredded_by = COALESCE(chat_session_deks.shredded_by, $3),
           shred_reason = COALESCE(chat_session_deks.shred_reason, $4)
       RETURNING shredded_at`,
      [sessionId, nowIso, input.actorId, input.reason.trim()],
    );

    await tx.query(
      `UPDATE chat_messages
       SET content_encrypted_ref = NULL,
           content_redacted = '',
           search_blind_hashes = '{}'::text[],
           whisper_metadata_jsonb = NULL
       WHERE session_id = $1`,
      [sessionId],
    );

    await tx.query(
      `UPDATE chat_sessions
       SET session_key_salt = NULL,
           session_blind_hashes = '{}'::text[],
           crypto_shredded_at = COALESCE(crypto_shredded_at, $2::timestamptz),
           dek_shredded_at = COALESCE(dek_shredded_at, $2::timestamptz),
           anonymized_at = COALESCE(anonymized_at, $2::timestamptz),
           last_message_preview = '',
           last_message_preview_enc = NULL,
           title = session_code,
           title_enc = NULL,
           verified_order_context_jsonb = NULL,
           customer_order_profile_jsonb = NULL,
           erp_receipt_cross_check_jsonb = NULL,
           handover_summary_jsonb = NULL,
           attributed_order_code = NULL,
           external_order_sn = NULL,
           updated_at = $2::timestamptz
       WHERE id = $1`,
      [sessionId, nowIso],
    );

    let objectKeys: string[] = [];
    let origKeys: string[] = [];
    if (input.purgeReceiptImages === true) {
      const attRes = await tx.query<{
        minio_object_key: string | null;
        original_private_object_key: string | null;
      }>(
        `SELECT minio_object_key, original_private_object_key
         FROM chat_receipt_attachments
         WHERE session_id = $1
         ORDER BY created_at ASC`,
        [sessionId],
      );
      objectKeys = attRes.rows
        .map((r) => String(r.minio_object_key ?? '').trim())
        .filter((k) => Boolean(k) && k !== SHREDDED_ATTACHMENT_OBJECT_KEY);
      origKeys = attRes.rows
        .map((r) => String(r.original_private_object_key ?? '').trim())
        .filter((k) => Boolean(k) && k !== SHREDDED_ATTACHMENT_OBJECT_KEY);
    }

    await scrubAuxiliaryPiiTablesTx(tx, [sessionId], input.purgeReceiptImages === true);

    return {
      effectiveShreddedAt: toIso(dekRes.rows[0]?.shredded_at ?? nowIso),
      attachmentObjectKeys: objectKeys,
      originalPrivateObjectKeys: origKeys,
      purgedAttachmentCount: objectKeys.length,
    };
  });

  return {
    sessionId,
    shredded: true,
    dekStatus: 'SHREDDED',
    shreddedAt: effectiveShreddedAt,
    auditLogId: input.auditLogId.trim(),
    purgedAttachmentCount,
    attachmentObjectKeys,
    originalPrivateObjectKeys,
  };
}

export async function executePiiRetentionJob(
  db: RagVectorDbClient,
  nowOverride?: Date,
): Promise<{
  anonymizedSessions: number;
  clearedMessageRefs: number;
  cutoffIso: string;
}> {
  const now = nowOverride ?? new Date();
  const cutoff = new Date(now.getTime() - PII_RETENTION_MS);
  const cutoffIso = cutoff.toISOString();
  const nowIso = now.toISOString();

  let anonymizedSessions = 0;
  let clearedMessageRefs = 0;

  while (true) {
    const batch = await db.transaction(async (tx) => {
      const expiredRes = await tx.query<{ id: string }>(
        `SELECT id FROM chat_sessions
         WHERE anonymized_at IS NULL
           AND last_message_at < $1::timestamptz
         ORDER BY last_message_at ASC
         LIMIT $2`,
        [cutoffIso, RETENTION_BATCH_SIZE],
      );
      const ids = expiredRes.rows.map((r) => String(r.id));
      if (ids.length === 0) {
        return { count: 0, clearedRefs: 0 };
      }

      const placeholders = ids.map((_, idx) => `$${idx + 1}`).join(', ');
      const refCountRes = await tx.query<{ cnt: number | string }>(
        `SELECT COUNT(*)::int AS cnt
         FROM chat_messages
         WHERE session_id IN (${placeholders})
           AND (content_encrypted_ref IS NOT NULL OR content_enc IS NOT NULL)`,
        ids,
      );
      const batchClearedRefs = Number(refCountRes.rows[0]?.cnt ?? 0);

      await tx.query(
        `UPDATE chat_messages
         SET content_encrypted_ref = NULL,
             content_redacted = '',
             search_blind_hashes = '{}'::text[],
             whisper_metadata_jsonb = NULL
         WHERE session_id IN (${placeholders})`,
        ids,
      );

      await tx.query(
        `UPDATE chat_session_deks
         SET wrapped_dek = NULL,
             status = 'SHREDDED',
             shredded_at = COALESCE(shredded_at, $${ids.length + 1}::timestamptz),
             shredded_by = COALESCE(shredded_by, 'system-retention-90d'),
             shred_reason = COALESCE(shred_reason, '90-day PII auto-anonymization retention policy')
         WHERE session_id IN (${placeholders})`,
        [...ids, nowIso],
      );

      await scrubAuxiliaryPiiTablesTx(tx, ids, true);

      await tx.query(
        `UPDATE chat_sessions
         SET guest_session_id = NULL,
             user_id = NULL,
             external_thread_id = NULL,
             external_order_sn = NULL,
             attributed_order_code = NULL,
             verified_order_context_jsonb = NULL,
             customer_order_profile_jsonb = NULL,
             erp_receipt_cross_check_jsonb = NULL,
             handover_summary_jsonb = NULL,
             status = 'ARCHIVED',
             ai_muted = TRUE,
             session_key_salt = NULL,
             session_blind_hashes = '{}'::text[],
             last_message_preview = '',
             last_message_preview_enc = NULL,
             title = session_code,
             title_enc = NULL,
             anonymized_at = COALESCE(anonymized_at, $${ids.length + 1}::timestamptz),
             crypto_shredded_at = COALESCE(crypto_shredded_at, $${ids.length + 1}::timestamptz),
             dek_shredded_at = COALESCE(dek_shredded_at, $${ids.length + 1}::timestamptz),
             updated_at = $${ids.length + 1}::timestamptz
         WHERE id IN (${placeholders})`,
        [...ids, nowIso],
      );

      return { count: ids.length, clearedRefs: batchClearedRefs };
    });

    if (batch.count === 0) break;
    anonymizedSessions += batch.count;
    clearedMessageRefs += batch.clearedRefs;
    if (batch.count < RETENTION_BATCH_SIZE) break;
  }

  return {
    anonymizedSessions,
    clearedMessageRefs,
    cutoffIso,
  };
}

export async function executeVerifySessionIntegrity(
  db: RagVectorDbClient,
  cryptoEngine: ChatCryptoEngine,
  sessionId: string,
): Promise<ChatSessionIntegrityAuditDto & { isValid: boolean }> {
  const [sessRes, msgsRes] = await Promise.all([
    db.query<{
      id: string;
      session_code: string;
      session_key_salt: string | null;
      encryption_version: number | string | null;
      crypto_shredded_at: string | Date | null;
      dek_shredded_at: string | Date | null;
    }>(
      `SELECT id, session_code, session_key_salt, encryption_version,
              crypto_shredded_at, dek_shredded_at
       FROM chat_sessions
       WHERE id = $1`,
      [sessionId],
    ),
    db.query<
      Pick<
        MessageDbRow,
        | 'id'
        | 'seq_no'
        | 'sender_type'
        | 'visibility'
        | 'created_at'
        | 'encryption_version'
        | 'content_enc'
        | 'content_redacted'
        | 'prev_integrity_hash'
        | 'integrity_hash'
        | 'attachments_jsonb'
      >
    >(
      `SELECT id, seq_no, sender_type, visibility, created_at,
              encryption_version, content_enc, content_redacted,
              prev_integrity_hash, integrity_hash, attachments_jsonb
       FROM chat_messages
       WHERE session_id = $1
       ORDER BY seq_no ASC`,
      [sessionId],
    ),
  ]);

  const sess = sessRes.rows[0];
  if (!sess) {
    throw new ChatSessionError(
      404,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy phiên trò chuyện "${sessionId}".`,
    );
  }

  const cryptoShreddedAt =
    toNullableIso(sess.crypto_shredded_at) ?? toNullableIso(sess.dek_shredded_at);
  const cryptoShredded = Boolean(cryptoShreddedAt);
  const encryptionVersion = Math.max(
    0,
    Math.round(Number(sess.encryption_version ?? 0)),
  );

  const messages: VerifiableChatChainMessage[] = msgsRes.rows.map((m) => {
    const msgEncVer = Math.max(0, Math.round(Number(m.encryption_version ?? 0)));
    const visibility =
      String(m.visibility ?? '').trim().toUpperCase() ===
      ChatMessageVisibility.INTERNAL_WHISPER
        ? ChatMessageVisibility.INTERNAL_WHISPER
        : ChatMessageVisibility.PUBLIC;
    return {
      id: String(m.id),
      seqNo: Number(m.seq_no),
      senderRole: String(m.sender_type),
      visibility,
      createdAt: toIso(m.created_at),
      encryptionVersion: msgEncVer,
      contentEnc: m.content_enc ?? null,
      contentPlaintext:
        msgEncVer === 0 && !m.content_enc ? String(m.content_redacted ?? '') : null,
      prevIntegrityHash: m.prev_integrity_hash ?? null,
      integrityHash: m.integrity_hash ?? null,
      attachments: parseJsonValue<unknown[]>(m.attachments_jsonb, []),
    };
  });

  const audit = cryptoEngine.verifySessionIntegrityChain({
    sessionId: String(sess.id),
    sessionCode: sess.session_code ? String(sess.session_code) : null,
    encryptionVersion,
    sessionKeySalt: sess.session_key_salt ?? null,
    cryptoShredded,
    cryptoShreddedAt,
    messages,
  });
  return {
    ...audit,
    isValid: audit.valid,
  };
}

export async function executeBackfillLegacyPlaintextChats(params: {
  db: RagVectorDbClient;
  cryptoEngine: ChatCryptoEngine;
  getActiveInFlightUserChatOpsCount(): number;
  batchSize?: number;
}): Promise<BackfillLegacyPlaintextChatsResult> {
  const { db, cryptoEngine, getActiveInFlightUserChatOpsCount, batchSize = 20 } = params;
  if (getActiveInFlightUserChatOpsCount() > 0) {
    return { processed: 0, migratedMessages: 0, skippedBusy: true };
  }

  const limit = Math.max(1, Math.min(100, Math.floor(batchSize)));
  const candidatesRes = await db.query<{ id: string }>(
    `SELECT s.id
     FROM chat_sessions s
     WHERE s.crypto_shredded_at IS NULL
       AND s.dek_shredded_at IS NULL
       AND (
         COALESCE(s.encryption_version, 0) = 0
         OR EXISTS (
           SELECT 1 FROM chat_messages m
           WHERE m.session_id = s.id
             AND COALESCE(m.encryption_version, 0) = 0
         )
       )
     ORDER BY s.updated_at ASC
     LIMIT $1`,
    [limit],
  );

  let processed = 0;
  let migratedMessages = 0;

  for (const candidate of candidatesRes.rows) {
    if (getActiveInFlightUserChatOpsCount() > 0) {
      return { processed, migratedMessages, skippedBusy: true };
    }

    const sessionId = String(candidate.id);
    const sessionMigratedCount = await db.transaction(async (tx) => {
      const sessRes = await tx.query<{
        id: string;
        session_code: string;
        title: string;
        title_enc: string | null;
        attributed_order_code: string | null;
        session_key_salt: string | null;
        encryption_version: number | string | null;
        crypto_shredded_at: string | Date | null;
        dek_shredded_at: string | Date | null;
        last_message_preview_enc: string | null;
        session_blind_hashes: string[] | string | null;
      }>(
        `SELECT id, session_code, title, title_enc, attributed_order_code,
                session_key_salt, encryption_version, crypto_shredded_at, dek_shredded_at,
                last_message_preview_enc, session_blind_hashes
         FROM chat_sessions
         WHERE id = $1
         FOR UPDATE`,
        [sessionId],
      );
      const sess = sessRes.rows[0];
      if (!sess || sess.crypto_shredded_at || sess.dek_shredded_at) {
        return -1;
      }

      const effectiveSalt =
        sess.session_key_salt?.trim() || cryptoEngine.generateSessionKeySalt();
      const dek = cryptoEngine.deriveSessionDek(effectiveSalt);
      const sessionCrypto: SessionCryptoContext = {
        sessionKeySalt: effectiveSalt,
        cryptoShredded: false,
        dek,
      };

      const msgsRes = await tx.query<
        Pick<
          MessageDbRow,
          | 'id'
          | 'session_id'
          | 'seq_no'
          | 'sender_type'
          | 'visibility'
          | 'content_redacted'
          | 'content_enc'
          | 'whisper_metadata_jsonb'
          | 'whisper_metadata_enc'
          | 'encryption_version'
          | 'prev_integrity_hash'
          | 'integrity_hash'
          | 'search_blind_hashes'
          | 'attachments_jsonb'
          | 'created_at'
        >
      >(
        `SELECT id, session_id, seq_no, sender_type, visibility,
                content_redacted, content_enc, whisper_metadata_jsonb, whisper_metadata_enc,
                encryption_version, prev_integrity_hash, integrity_hash,
                search_blind_hashes, attachments_jsonb, created_at
         FROM chat_messages
         WHERE session_id = $1
         ORDER BY seq_no ASC`,
        [sessionId],
      );

      let prevHash: string = CHAT_INTEGRITY_GENESIS_HASH;
      let lastPublicPlaintext: string | null = null;
      let migratedInSession = 0;

      let sessionHashes = cryptoEngine.mergeBlindSearchHashes(
        parseTextArray(sess.session_blind_hashes),
        cryptoEngine.buildBlindSearchHashes(
          [sess.session_code, sess.attributed_order_code ?? '']
            .filter(Boolean)
            .join(' '),
          32,
        ),
        MAX_SESSION_BLIND_INDEX_HASHES,
      );

      for (const m of msgsRes.rows) {
        const msgEncVer = Math.max(0, Math.round(Number(m.encryption_version ?? 0)));
        const visibility =
          String(m.visibility ?? '').trim().toUpperCase() ===
          ChatMessageVisibility.INTERNAL_WHISPER
            ? ChatMessageVisibility.INTERNAL_WHISPER
            : ChatMessageVisibility.PUBLIC;
        const createdAtIso = toIso(m.created_at);

        const plaintext =
          typeof m.content_enc === 'string' && m.content_enc.length > 0
            ? decryptMessageContentOnRam(cryptoEngine, m, sessionCrypto)
            : String(m.content_redacted ?? '');

        const nextContentEnc =
          typeof m.content_enc === 'string' && m.content_enc.length > 0
            ? m.content_enc
            : cryptoEngine.encryptPayload({
                plaintext,
                dek,
                aadContext: {
                  sessionId,
                  targetType: 'chat_message',
                  recordId: String(m.id),
                  senderRole: String(m.sender_type),
                  visibility,
                },
              });

        let nextWhisperMetaEnc = m.whisper_metadata_enc ?? null;
        let shouldClearWhisperJsonb = false;
        if (!nextWhisperMetaEnc && m.whisper_metadata_jsonb != null) {
          const parsedMeta = parseJsonValue<unknown>(m.whisper_metadata_jsonb, null);
          if (
            parsedMeta &&
            typeof parsedMeta === 'object' &&
            Object.keys(parsedMeta as object).length > 0
          ) {
            nextWhisperMetaEnc = cryptoEngine.encryptPayload({
              plaintext: JSON.stringify(parsedMeta),
              dek,
              aadContext: {
                sessionId,
                targetType: 'whisper_meta',
                recordId: String(m.id),
                senderRole: String(m.sender_type),
                visibility,
              },
            });
            shouldClearWhisperJsonb = true;
          }
        }

        const nextIntegrityHash = cryptoEngine.computeMessageIntegrityHash({
          sessionId,
          messageId: String(m.id),
          prevIntegrityHash: prevHash,
          senderRole: String(m.sender_type),
          visibility,
          createdAtIso,
          plaintext,
          attachments: parseJsonValue<unknown[]>(m.attachments_jsonb, []),
        });

        const nextMsgBlindHashes = cryptoEngine.mergeBlindSearchHashes(
          parseTextArray(m.search_blind_hashes),
          cryptoEngine.buildBlindSearchHashes(
            plaintext,
            MAX_MESSAGE_BLIND_INDEX_HASHES,
          ),
          MAX_MESSAGE_BLIND_INDEX_HASHES,
        );

        if (visibility === ChatMessageVisibility.PUBLIC) {
          lastPublicPlaintext = plaintext;
          sessionHashes = cryptoEngine.mergeBlindSearchHashes(
            sessionHashes,
            nextMsgBlindHashes,
            MAX_SESSION_BLIND_INDEX_HASHES,
          );
        }

        const needsRowUpdate =
          msgEncVer === 0 ||
          m.content_redacted !== '' ||
          m.prev_integrity_hash !== prevHash ||
          m.integrity_hash !== nextIntegrityHash ||
          shouldClearWhisperJsonb;

        if (needsRowUpdate) {
          await tx.query(
            `UPDATE chat_messages
             SET encryption_version = 1,
                 content_enc = $2,
                 content_redacted = '',
                 whisper_metadata_enc = COALESCE($3, whisper_metadata_enc),
                 whisper_metadata_jsonb = CASE
                   WHEN $4::boolean THEN '{}'::jsonb
                   ELSE whisper_metadata_jsonb
                 END,
                 prev_integrity_hash = $5,
                 integrity_hash = $6,
                 search_blind_hashes = $7::text[]
             WHERE id = $1`,
            [
              m.id,
              nextContentEnc,
              nextWhisperMetaEnc,
              shouldClearWhisperJsonb,
              prevHash,
              nextIntegrityHash,
              nextMsgBlindHashes,
            ],
          );
          if (msgEncVer === 0) {
            migratedInSession += 1;
          }
        }

        prevHash = nextIntegrityHash;
      }

      let nextTitleOnDisk = sess.title || DEFAULT_SESSION_TITLE;
      let nextTitleEnc = sess.title_enc ?? null;
      if (
        !nextTitleEnc &&
        sess.title &&
        sess.title.trim() !== '' &&
        sess.title.trim() !== DEFAULT_SESSION_TITLE &&
        sess.title.trim() !== ENCRYPTED_TITLE_PLACEHOLDER_VI
      ) {
        const encTitle = encryptSessionTitleForStorage(
          cryptoEngine,
          sessionId,
          sess.title.trim(),
          dek,
        );
        nextTitleOnDisk = encTitle.titleOnDisk;
        nextTitleEnc = encTitle.titleEnc;
        sessionHashes = cryptoEngine.mergeBlindSearchHashes(
          sessionHashes,
          cryptoEngine.buildBlindSearchHashes(sess.title.trim(), 32),
          MAX_SESSION_BLIND_INDEX_HASHES,
        );
      }

      const nextPreviewEnc =
        lastPublicPlaintext !== null
          ? encryptSessionPreviewForStorage(
              cryptoEngine,
              sessionId,
              lastPublicPlaintext,
              dek,
            )
          : (sess.last_message_preview_enc ?? null);

      await tx.query(
        `UPDATE chat_sessions
         SET session_key_salt = $2,
             encryption_version = 1,
             title = $3,
             title_enc = $4,
             last_message_preview = '',
             last_message_preview_enc = $5,
             session_blind_hashes = $6::text[],
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          effectiveSalt,
          nextTitleOnDisk,
          nextTitleEnc,
          nextPreviewEnc,
          sessionHashes,
        ],
      );

      return migratedInSession;
    });

    if (sessionMigratedCount >= 0) {
      processed += 1;
      migratedMessages += sessionMigratedCount;
    }
  }

  return {
    processed,
    migratedMessages,
    skippedBusy: false,
  };
}
