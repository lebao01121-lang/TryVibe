import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ATELIER_RAG_KNOWLEDGE_DOCS,
  CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
  CHAT_INTEGRITY_GENESIS_HASH,
  CHAT_PAYLOAD_ENC_PREFIX,
} from '@atelier/ai-harness';
import {
  ChatChannel,
  ChatIntegrityChainReason,
  ChatMessageVisibility,
  ChatProofViewLevel,
  ChatSessionDekStatus,
  Role,
  type ChatMessageDTO,
  type ChatSessionDTO,
  type ChatSessionDetailDTO,
  type ChatSessionIntegrityAuditDto,
  type WhisperAssistMetadata,
} from '@atelier/contracts';
import { createChatCryptoEngineFromConfig, loadConfig } from './config.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

describe('Stage 2 & 3 — Zero-Plaintext Chat Storage Encryption (AES-256-GCM), SHA-256 Hash Chain, Blind Index & Crypto-Shred (DoD 1-5, PGlite)', () => {
  const testDataDir = resolve(
    process.cwd(),
    '../../.project-data/tmp/vitest-pgdata',
    `chat-storage-crypto-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'chat-storage-crypto-internal-secret-2026!';
  const piiSecret = 'chat-storage-crypto-pii-kek-secret-2026-32b!';

  let app: McpCopilotApp;
  let baseUrl: string;

  async function reqJson<T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    options: {
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{
    status: number;
    json: {
      success?: boolean;
      data?: T;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
      [key: string]: unknown;
    };
  }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        'x-internal-secret': internalSecret,
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers ?? {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const json = (await res.json()) as {
      success?: boolean;
      data?: T;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
      [key: string]: unknown;
    };
    return { status: res.status, json };
  }

  beforeAll(async () => {
    mkdirSync(testDataDir, { recursive: true });
    const baseCfg = loadConfig();
    app = createMcpCopilotServer(
      {
        ...baseCfg,
        port: 0,
        host: '127.0.0.1',
        ragVectorDatabaseUrl: '',
        ragDataDirRoot: testDataDir,
        ragDbName: 'rag_vector_db_storage_crypto',
        ollamaOfflineMode: true,
        internalServiceSecret: internalSecret,
        piiEncryptionSecret: piiSecret,
        piiRetentionIntervalMs: 0,
      },
      {
        disableHttpRealtimeCallback: true,
        lifecycleSweepIntervalMs: 0,
      },
    );

    await app.ragService.initPersistence();
    for (const doc of ATELIER_RAG_KNOWLEDGE_DOCS.slice(0, 3)) {
      await app.ragService.createDocument({
        id: doc.id,
        title: doc.title,
        content: doc.content,
        category: doc.category ?? doc.domain,
        domain: doc.domain,
        sourceUri: doc.sourceUri,
        metadata: doc.metadata,
        updatedBy: 'chat-storage-crypto-spec',
      });
    }

    await new Promise<void>((resolveListen) => {
      app.server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 90_000);

  afterAll(async () => {
    await new Promise<void>((resolveClose) => {
      app.server.close(() => resolveClose());
    });
    await app.close().catch(() => undefined);
    rmSync(testDataDir, { recursive: true, force: true });
  });

  // ===========================================================================
  // DoD 1: Zero Plaintext on Disk + Transparent RAM Decryption + Per-Session Salt
  // ===========================================================================
  it('DoD 1: stores ZERO plaintext on disk (content_redacted="", title placeholder, whisper_metadata_jsonb="{}") while transparently decrypting on RAM with unique per-session HKDF salts', async () => {
    const guestA = `guest_dod1_a_${randomUUID().slice(0, 8)}`;
    const guestB = `guest_dod1_b_${randomUUID().slice(0, 8)}`;
    const customTitle = 'Tư vấn đổi size áo sơ mi lụa trắng đơn ORD-2026-007701';
    const sharedMessage =
      'Cho mình hỏi chính sách đổi trả áo sơ mi lụa đơn ORD-2026-007701, SĐT 0912345678';

    const sARes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: { guestSessionId: guestA, title: customTitle },
        headers: { 'x-guest-session-id': guestA },
      },
    );
    expect(sARes.status).toBe(201);
    const sessionAId = sARes.json.data!.session.id;
    expect(sARes.json.data!.session.title).toBe(customTitle);
    expect(sARes.json.data!.session.encryptionVersion).toBe(1);
    expect(sARes.json.data!.session.storageEncrypted).toBe(true);

    const sBRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: { guestSessionId: guestB },
        headers: { 'x-guest-session-id': guestB },
      },
    );
    expect(sBRes.status).toBe(201);
    const sessionBId = sBRes.json.data!.session.id;

    // Send identical message to both sessions
    const turnA = await reqJson<{
      userMessage: ChatMessageDTO;
      assistantMessage: ChatMessageDTO | null;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionAId}/messages`, {
      body: { message: sharedMessage, guestSessionId: guestA },
      headers: { 'x-guest-session-id': guestA },
    });
    expect(turnA.status).toBe(200);
    expect(turnA.json.data!.userMessage.contentRedacted).toContain('sơ mi lụa');
    expect(turnA.json.data!.userMessage.contentRedacted).toContain('[REDACTED_PHONE]');

    const turnB = await reqJson<{ userMessage: ChatMessageDTO }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${sessionBId}/messages`,
      {
        body: { message: sharedMessage, guestSessionId: guestB },
        headers: { 'x-guest-session-id': guestB },
      },
    );
    expect(turnB.status).toBe(200);

    // Append an INTERNAL_WHISPER pair with sensitive whisperMetadata to Session A
    const whisperMeta: WhisperAssistMetadata = {
      internalAnalysisVi:
        'Phân tích nội bộ mật: đơn ORD-2026-007701 giao cách đây 3 ngày, đủ điều kiện đổi size M.',
      orderSnapshotCard: null,
      policyCheckResult: null,
      stockAvailabilityItems: [],
      suggestedCustomerReplyVi:
        'Dạ đơn ORD-2026-007701 của quý khách hoàn toàn đủ điều kiện đổi size M ạ.',
      citations: [],
      aiMutedPreserved: true,
      mentionedOrderCodes: ['ORD-2026-007701'],
      visibilityLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
      modelUsed: 'tryvibe-whisper-deterministic',
      usedDeterministicFallback: true,
    };
    const whisperPair = await app.chatSessionService.appendInternalWhisperPair({
      sessionId: sessionAId,
      actorId: 'staff_01',
      actorName: 'CSKH Minh Anh',
      promptText: '@TryVibe AI kiểm tra đơn ORD-2026-007701 mật nội bộ',
      whisperMetadata: whisperMeta,
    });
    expect(whisperPair.whisperMessage.whisperMetadata?.internalAnalysisVi).toBe(
      whisperMeta.internalAnalysisVi,
    );

    // RAW SQL INSPECTION: prove ZERO plaintext on disk!
    const db = await app.ragService.getRagDbClient();
    const sessRows = await db.query<{
      id: string;
      session_key_salt: string | null;
      encryption_version: number;
      title: string;
      title_enc: string | null;
      last_message_preview: string | null;
      last_message_preview_enc: string | null;
      session_blind_hashes: string[];
    }>(
      `SELECT id, session_key_salt, encryption_version, title, title_enc,
              last_message_preview, last_message_preview_enc, session_blind_hashes
       FROM chat_sessions
       WHERE id IN ($1, $2)`,
      [sessionAId, sessionBId],
    );
    const rawA = sessRows.rows.find((r) => r.id === sessionAId)!;
    const rawB = sessRows.rows.find((r) => r.id === sessionBId)!;

    expect(rawA.encryption_version).toBe(1);
    expect(rawA.session_key_salt).toMatch(/^[0-9a-f]{64}$/);
    expect(rawB.session_key_salt).toMatch(/^[0-9a-f]{64}$/);
    expect(rawA.session_key_salt).not.toBe(rawB.session_key_salt);

    expect(rawA.title).toBe('Phiên hội thoại được mã hóa');
    expect(rawA.title).not.toContain('sơ mi lụa');
    expect(rawA.title_enc?.startsWith(CHAT_PAYLOAD_ENC_PREFIX)).toBe(true);
    expect(rawA.last_message_preview).toBe('');
    expect(rawA.last_message_preview_enc?.startsWith(CHAT_PAYLOAD_ENC_PREFIX)).toBe(true);
    expect(rawA.session_blind_hashes.length).toBeGreaterThan(0);

    const msgRowsA = await db.query<{
      id: string;
      seq_no: number;
      visibility: string;
      content_redacted: string;
      content_enc: string | null;
      whisper_metadata_jsonb: unknown;
      whisper_metadata_enc: string | null;
      encryption_version: number;
      prev_integrity_hash: string | null;
      integrity_hash: string | null;
      search_blind_hashes: string[];
    }>(
      `SELECT id, seq_no, visibility, content_redacted, content_enc,
              whisper_metadata_jsonb, whisper_metadata_enc, encryption_version,
              prev_integrity_hash, integrity_hash, search_blind_hashes
       FROM chat_messages
       WHERE session_id = $1
       ORDER BY seq_no ASC`,
      [sessionAId],
    );
    expect(msgRowsA.rows.length).toBeGreaterThanOrEqual(4);

    // Every single row has ZERO plaintext in content_redacted & valid continuous hash chain
    let expectedPrev: string = CHAT_INTEGRITY_GENESIS_HASH;
    for (const row of msgRowsA.rows) {
      expect(row.encryption_version).toBe(1);
      expect(row.content_redacted).toBe('');
      expect(row.content_enc?.startsWith(CHAT_PAYLOAD_ENC_PREFIX)).toBe(true);
      expect(row.content_enc).not.toContain('sơ mi lụa');
      expect(row.content_enc).not.toContain('ORD-2026-007701');
      expect(row.prev_integrity_hash).toBe(expectedPrev);
      expect(row.integrity_hash).toMatch(/^[0-9a-f]{64}$/);
      expectedPrev = row.integrity_hash!;
    }

    // Whisper metadata stored encrypted on disk, whisper_metadata_jsonb has zero sensitive plaintext
    const rawWhisperMsg = msgRowsA.rows.find(
      (r) => r.id === whisperPair.whisperMessage.id,
    )!;
    expect(rawWhisperMsg.whisper_metadata_enc?.startsWith(CHAT_PAYLOAD_ENC_PREFIX)).toBe(
      true,
    );
    expect(JSON.stringify(rawWhisperMsg.whisper_metadata_jsonb ?? {})).toBe('{}');
    expect(JSON.stringify(rawWhisperMsg.whisper_metadata_jsonb ?? {})).not.toContain(
      'Phân tích nội bộ mật',
    );

    // Identical plaintext in Session A vs Session B produces distinct ciphertexts
    const msgRowB = await db.query<{ content_enc: string }>(
      `SELECT content_enc FROM chat_messages WHERE id = $1`,
      [turnB.json.data!.userMessage.id],
    );
    const msgRowAUser = msgRowsA.rows.find(
      (r) => r.id === turnA.json.data!.userMessage.id,
    )!;
    expect(msgRowAUser.content_enc).not.toBe(msgRowB.rows[0]?.content_enc);

    // Transparent RAM decryption via Admin API & sliding window history
    const adminDetail = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/admin/sessions/${sessionAId}`,
      { headers: { 'x-actor-id': 'admin-01', 'x-actor-roles': Role.SUPER_ADMIN } },
    );
    expect(adminDetail.status).toBe(200);
    expect(adminDetail.json.data!.session.title).toBe(customTitle);
    expect(adminDetail.json.data!.session.lastMessagePreview).toBeTruthy();
    const adminUserMsg = adminDetail.json.data!.messages.find(
      (m) => m.id === turnA.json.data!.userMessage.id,
    );
    expect(adminUserMsg?.contentRedacted).toContain('sơ mi lụa');
    const adminWhisperMsg = adminDetail.json.data!.messages.find(
      (m) => m.id === whisperPair.whisperMessage.id,
    );
    expect(adminWhisperMsg?.whisperMetadata?.internalAnalysisVi).toBe(
      whisperMeta.internalAnalysisVi,
    );

    const history = await app.chatSessionService.loadSlidingWindowHistory(sessionAId, 12);
    expect(history.some((h) => h.content.includes('sơ mi lụa'))).toBe(true);
    expect(history.some((h) => h.content.includes('Phân tích nội bộ mật'))).toBe(false);
  });

  // ===========================================================================
  // DoD 2: Tamper-Evident Hash Chain, AAD Protection & SUPER_ADMIN RBAC
  // ===========================================================================
  it('DoD 2: enforces SUPER_ADMIN RBAC on integrity-audit and detects ciphertext tamper, AAD row swap, visibility downgrade, middle-row SQL deletion, and timestamp edit', async () => {
    const guestId = `guest_dod2_${randomUUID().slice(0, 8)}`;
    const created = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      { body: { guestSessionId: guestId }, headers: { 'x-guest-session-id': guestId } },
    );
    const sessionId = created.json.data!.session.id;

    // Generate 2 public messages + 2 whisper messages = 4 chained rows
    const turn = await reqJson<{
      userMessage: ChatMessageDTO;
      assistantMessage: ChatMessageDTO | null;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: { message: 'Kiểm tra đơn ORD-2026-008811 giao chậm', guestSessionId: guestId },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(turn.status).toBe(200);

    const whisperPair = await app.chatSessionService.appendInternalWhisperPair({
      sessionId,
      actorId: 'staff_audit',
      promptText: '@TryVibe AI đối soát đơn ORD-2026-008811',
      whisperMetadata: {
        internalAnalysisVi: 'Đơn đang trung chuyển.',
        orderSnapshotCard: null,
        policyCheckResult: null,
        stockAvailabilityItems: [],
        suggestedCustomerReplyVi: 'Đơn của anh/chị đang trên đường giao ạ.',
        citations: [],
        aiMutedPreserved: true,
        mentionedOrderCodes: ['ORD-2026-008811'],
        visibilityLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
      },
    });

    // RBAC check: non-SUPER_ADMIN MUST receive 403 on BOTH routes!
    for (const nonSuperRole of [
      Role.ORDER_STAFF,
      Role.WAREHOUSE_MANAGER,
      Role.CATALOG_AI_OPERATOR,
      Role.CUSTOMER,
    ]) {
      const r1 = await reqJson(
        'GET',
        `/internal/chatbot/admin/sessions/${sessionId}/integrity-audit`,
        { headers: { 'x-actor-id': 'u-denied', 'x-actor-roles': nonSuperRole } },
      );
      expect(r1.status).toBe(403);

      const r2 = await reqJson(
        'GET',
        `/internal/chat/sessions/${sessionId}/integrity-audit`,
        { headers: { 'x-actor-id': 'u-denied', 'x-actor-roles': nonSuperRole } },
      );
      expect(r2.status).toBe(403);
    }

    // SUPER_ADMIN receives 200 VALID on BOTH routes
    const auditAdmin = await reqJson<ChatSessionIntegrityAuditDto>(
      'GET',
      `/internal/chatbot/admin/sessions/${sessionId}/integrity-audit`,
      { headers: { 'x-actor-id': 'sa-01', 'x-actor-roles': Role.SUPER_ADMIN } },
    );
    expect(auditAdmin.status).toBe(200);
    expect(auditAdmin.json.data!.valid).toBe(true);
    expect(auditAdmin.json.data!.reason).toBe(ChatIntegrityChainReason.VALID);
    expect(auditAdmin.json.data!.storageEncrypted).toBe(true);
    expect(auditAdmin.json.data!.verifiedMessages).toBe(
      auditAdmin.json.data!.totalMessages,
    );
    expect(auditAdmin.json.data!.totalMessages).toBeGreaterThanOrEqual(4);
    expect(auditAdmin.json.data!.legacyUnchainedMessages).toBe(0);

    const auditAlias = await reqJson<ChatSessionIntegrityAuditDto>(
      'GET',
      `/internal/chat/sessions/${sessionId}/integrity-audit`,
      { headers: { 'x-actor-id': 'sa-01', 'x-actor-roles': Role.SUPER_ADMIN } },
    );
    expect(auditAlias.status).toBe(200);
    expect(auditAlias.json.data!.valid).toBe(true);

    const db = await app.ragService.getRagDbClient();
    const msgsRes = await db.query<{
      id: string;
      seq_no: number;
      content_enc: string;
      created_at: string | Date;
      visibility: string;
    }>(
      `SELECT id, seq_no, content_enc, created_at, visibility
       FROM chat_messages
       WHERE session_id = $1
       ORDER BY seq_no ASC`,
      [sessionId],
    );
    const [m1, m2] = msgsRes.rows;
    const mWhisper = msgsRes.rows.find((m) => m.id === whisperPair.whisperMessage.id)!;

    // Tamper 2A: Ciphertext swap (copy valid content_enc of m2 into m1 -> AAD recordId mismatch!)
    await db.query(`UPDATE chat_messages SET content_enc = $2 WHERE id = $1`, [
      m1.id,
      m2.content_enc,
    ]);
    const swapAudit = await app.chatSessionService.verifySessionIntegrity(sessionId);
    expect(swapAudit.valid).toBe(false);
    expect(swapAudit.reason).toBe(ChatIntegrityChainReason.DECRYPTION_AUTH_FAILED);
    expect(swapAudit.brokenAtMessageId).toBe(m1.id);
    expect(swapAudit.brokenAtSeqNo).toBe(m1.seq_no);
    // Restore m1.content_enc
    await db.query(`UPDATE chat_messages SET content_enc = $2 WHERE id = $1`, [
      m1.id,
      m1.content_enc,
    ]);

    // Tamper 2B: Visibility downgrade (INTERNAL_WHISPER -> PUBLIC -> AAD visibility mismatch!)
    await db.query(
      `UPDATE chat_messages SET visibility = 'PUBLIC' WHERE id = $1`,
      [mWhisper.id],
    );
    const visAudit = await app.chatSessionService.verifySessionIntegrity(sessionId);
    expect(visAudit.valid).toBe(false);
    expect(visAudit.reason).toBe(ChatIntegrityChainReason.DECRYPTION_AUTH_FAILED);
    expect(visAudit.brokenAtMessageId).toBe(mWhisper.id);
    expect(visAudit.brokenAtSeqNo).toBe(mWhisper.seq_no);
    // Restore visibility
    await db.query(
      `UPDATE chat_messages SET visibility = 'INTERNAL_WHISPER' WHERE id = $1`,
      [mWhisper.id],
    );

    // Tamper 2C: Metadata timestamp edit (valid GCM decrypt, broken HMAC-SHA256 -> HASH_MISMATCH!)
    await db.query(
      `UPDATE chat_messages SET created_at = created_at + INTERVAL '5 minutes' WHERE id = $1`,
      [m2.id],
    );
    const tsAudit = await app.chatSessionService.verifySessionIntegrity(sessionId);
    expect(tsAudit.valid).toBe(false);
    expect(tsAudit.reason).toBe(ChatIntegrityChainReason.HASH_MISMATCH);
    expect(tsAudit.brokenAtMessageId).toBe(m2.id);
    expect(tsAudit.brokenAtSeqNo).toBe(m2.seq_no);
    // Restore timestamp
    await db.query(`UPDATE chat_messages SET created_at = $2::timestamptz WHERE id = $1`, [
      m2.id,
      new Date(m2.created_at).toISOString(),
    ]);

    // Confirm restored chain is VALID again
    const restoredAudit = await app.chatSessionService.verifySessionIntegrity(sessionId);
    expect(restoredAudit.valid).toBe(true);

    // Tamper 2D: Middle-row SQL deletion -> CHAIN_LINK_BROKEN on the next surviving row!
    const m3 = msgsRes.rows[2];
    await db.query(`DELETE FROM chat_messages WHERE id = $1`, [m2.id]);
    const deleteAudit = await app.chatSessionService.verifySessionIntegrity(sessionId);
    expect(deleteAudit.valid).toBe(false);
    expect(deleteAudit.reason).toBe(ChatIntegrityChainReason.CHAIN_LINK_BROKEN);
    expect(deleteAudit.brokenAtMessageId).toBe(m3.id);
    expect(deleteAudit.brokenAtSeqNo).toBe(m3.seq_no);
  });

  // ===========================================================================
  // DoD 3: Blind-Index Search on Encrypted Data (GIN TEXT[] + VN + Business Codes)
  // ===========================================================================
  it('DoD 3: verifies GIN indexes exist on PGlite and blind-index search matches ORD-..., ORD..., BL-..., "hoàn tiền", "sơ mi lụa", and phone tokens without plaintext', async () => {
    // Verify GIN indexes created by schema.sql on PGlite
    const db = await app.ragService.getRagDbClient();
    const idxRes = await db.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE indexname IN ('idx_chat_sessions_blind_hashes', 'idx_chat_messages_blind_hashes')`,
    );
    expect(idxRes.rows.length).toBe(2);
    for (const row of idxRes.rows) {
      expect(row.indexdef.toLowerCase()).toContain('using gin');
    }

    const guestTarget = `guest_dod3_target_${randomUUID().slice(0, 8)}`;
    const guestNoise = `guest_dod3_noise_${randomUUID().slice(0, 8)}`;

    const targetSess = (
      await reqJson<{ session: ChatSessionDTO }>(
        'POST',
        '/internal/chatbot/storefront/sessions',
        { body: { guestSessionId: guestTarget }, headers: { 'x-guest-session-id': guestTarget } },
      )
    ).json.data!.session;

    const noiseSess = (
      await reqJson<{ session: ChatSessionDTO }>(
        'POST',
        '/internal/chatbot/storefront/sessions',
        { body: { guestSessionId: guestNoise }, headers: { 'x-guest-session-id': guestNoise } },
      )
    ).json.data!.session;

    await reqJson('POST', `/internal/chatbot/storefront/sessions/${targetSess.id}/messages`, {
      body: {
        message:
          'Mình muốn hoàn tiền áo sơ mi lụa đơn ORD-2026-009988, biên lai BL-2026-004411, SĐT 0988776655',
        guestSessionId: guestTarget,
      },
      headers: { 'x-guest-session-id': guestTarget },
    });

    await reqJson('POST', `/internal/chatbot/storefront/sessions/${noiseSess.id}/messages`, {
      body: {
        message: 'Tư vấn đầm dự tiệc chất liệu linen màu xanh rêu',
        guestSessionId: guestNoise,
      },
      headers: { 'x-guest-session-id': guestNoise },
    });

    const queries = [
      'ORD-2026-009988',
      'ORD2026009988',
      'BL-2026-004411',
      'hoàn tiền',
      'hoan tien',
      'sơ mi lụa',
      'so mi lua',
      '0988776655',
      'tel4:6655',
    ];

    for (const q of queries) {
      const searchRes = await reqJson<{ sessions: ChatSessionDTO[] }>(
        'GET',
        `/internal/chatbot/admin/sessions?search=${encodeURIComponent(q)}`,
        { headers: { 'x-actor-id': 'admin-search', 'x-actor-roles': Role.SUPER_ADMIN } },
      );
      expect(searchRes.status).toBe(200);
      const matchedIds = searchRes.json.data!.sessions.map((s) => s.id);
      expect(matchedIds, `Expected blind search "${q}" to find target session`).toContain(
        targetSess.id,
      );
      expect(matchedIds, `Expected blind search "${q}" NOT to match noise session`).not.toContain(
        noiseSess.id,
      );
    }
  });

  // ===========================================================================
  // DoD 4: Legacy v0 Read + Gentle Idle Backfill + Irreversible Crypto-Shred & Retention
  // ===========================================================================
  it('DoD 4: reads legacy v0 plaintext safely, yields backfill during active chat, migrates v0 -> v1 on idle, and proves irreversible Crypto-Shred & 90-day retention without 500s', async () => {
    const db = await app.ragService.getRagDbClient();
    const legacySessionId = `sess_legacy_${randomUUID().slice(0, 8)}`;
    const legacyGuestId = `guest_legacy_${randomUUID().slice(0, 8)}`;
    const legacyMsg1Id = `msg_legacy_1_${randomUUID().slice(0, 8)}`;
    const legacyMsg2Id = `msg_legacy_2_${randomUUID().slice(0, 8)}`;
    const legacyTitle = 'Hỗ trợ đổi size váy lụa đơn ORD-2025-000111';
    const legacyText1 = 'Khách cũ cần đổi size váy lụa đơn ORD-2025-000111';
    const legacyText2 = 'Dạ TryVibe Fashion Store hỗ trợ đổi size trong 7 ngày ạ.';

    await db.query(
      `INSERT INTO chat_sessions (
         id, session_code, channel, status, guest_session_id, actor_role,
         title, encryption_version, session_key_salt, csat_up_count, last_message_at, created_at, updated_at
       ) VALUES ($1, $2, 'STOREFRONT', 'ACTIVE', $3, 'GUEST_CUSTOMER', $4, 0, NULL, 1, NOW(), NOW(), NOW())`,
      [legacySessionId, `SF-LEG-${randomUUID().slice(0, 6).toUpperCase()}`, legacyGuestId, legacyTitle],
    );
    await db.query(
      `INSERT INTO chat_messages (
         id, session_id, seq_no, sender_type, sender_id, content_redacted,
         pii_masked_types_jsonb, rag_status, encryption_version, created_at
       ) VALUES
         ($1, $3, 1, 'USER', $4, $5, '["PHONE"]'::jsonb, 'SKIPPED', 0, NOW() - INTERVAL '2 minutes'),
         ($2, $3, 2, 'AI_ASSISTANT', 'qwen', $6, '[]'::jsonb, 'HIT', 0, NOW() - INTERVAL '1 minute')`,
      [legacyMsg1Id, legacyMsg2Id, legacySessionId, legacyGuestId, legacyText1, legacyText2],
    );

    // 1. Legacy v0 session reads transparently BEFORE backfill
    const preDetail = await app.chatSessionService.getSessionDetail(legacySessionId, {
      isSuperAdmin: true,
    });
    expect(preDetail.session.title).toBe(legacyTitle);
    expect(preDetail.session.encryptionVersion).toBe(0);
    expect(preDetail.session.storageEncrypted).toBe(false);
    expect(preDetail.session.lastMessagePreview).toBe(legacyText2);
    expect(preDetail.messages.map((m) => m.contentRedacted)).toEqual([
      legacyText1,
      legacyText2,
    ]);

    const preAudit = await app.chatSessionService.verifySessionIntegrity(legacySessionId);
    expect(preAudit.valid).toBe(true);
    expect(preAudit.legacyUnchainedMessages).toBe(2);
    expect(preAudit.verifiedMessages).toBe(0);

    // 2. Backfill MUST yield immediately when user chat op is in-flight
    const endInFlight = app.chatSessionService.beginInFlightUserChatOp();
    try {
      const busyRes = await app.chatSessionService.backfillLegacyPlaintextChats(20);
      expect(busyRes.skippedBusy).toBe(true);
      expect(busyRes.processed).toBe(0);
    } finally {
      endInFlight();
    }

    // 3. Backfill migrates legacy v0 -> v1 cleanly when idle
    const backfillRes = await app.chatSessionService.backfillLegacyPlaintextChats(20);
    expect(backfillRes.skippedBusy).toBe(false);
    expect(backfillRes.processed).toBeGreaterThanOrEqual(1);
    expect(backfillRes.migratedMessages).toBeGreaterThanOrEqual(2);

    // Verify raw DB after backfill: ZERO plaintext on disk!
    const migratedSessRaw = await db.query<{
      encryption_version: number;
      session_key_salt: string | null;
      title: string;
      title_enc: string | null;
      last_message_preview: string | null;
      last_message_preview_enc: string | null;
    }>(
      `SELECT encryption_version, session_key_salt, title, title_enc,
              last_message_preview, last_message_preview_enc
       FROM chat_sessions WHERE id = $1`,
      [legacySessionId],
    );
    expect(migratedSessRaw.rows[0]?.encryption_version).toBe(1);
    expect(migratedSessRaw.rows[0]?.session_key_salt).toMatch(/^[0-9a-f]{64}$/);
    expect(migratedSessRaw.rows[0]?.title).toBe('Phiên hội thoại được mã hóa');
    expect(migratedSessRaw.rows[0]?.title_enc?.startsWith(CHAT_PAYLOAD_ENC_PREFIX)).toBe(true);
    expect(migratedSessRaw.rows[0]?.last_message_preview).toBe('');
    expect(
      migratedSessRaw.rows[0]?.last_message_preview_enc?.startsWith(CHAT_PAYLOAD_ENC_PREFIX),
    ).toBe(true);

    const migratedMsgsRaw = await db.query<{
      content_redacted: string;
      content_enc: string | null;
      encryption_version: number;
      integrity_hash: string | null;
    }>(
      `SELECT content_redacted, content_enc, encryption_version, integrity_hash
       FROM chat_messages WHERE session_id = $1 ORDER BY seq_no ASC`,
      [legacySessionId],
    );
    for (const r of migratedMsgsRaw.rows) {
      expect(r.encryption_version).toBe(1);
      expect(r.content_redacted).toBe('');
      expect(r.content_enc?.startsWith(CHAT_PAYLOAD_ENC_PREFIX)).toBe(true);
      expect(r.integrity_hash).toMatch(/^[0-9a-f]{64}$/);
    }

    // Post-backfill read, integrity audit & blind search all work seamlessly!
    const postAudit = await app.chatSessionService.verifySessionIntegrity(legacySessionId);
    expect(postAudit.valid).toBe(true);
    expect(postAudit.verifiedMessages).toBe(2);
    expect(postAudit.legacyUnchainedMessages).toBe(0);

    const postDetail = await app.chatSessionService.getSessionDetail(legacySessionId, {
      isSuperAdmin: true,
    });
    expect(postDetail.session.title).toBe(legacyTitle);
    expect(postDetail.messages.map((m) => m.contentRedacted)).toEqual([
      legacyText1,
      legacyText2,
    ]);

    const blindHitAfterBackfill = await app.chatSessionService.listSessions({
      search: 'ORD2025000111',
      includeInternalWhispers: true,
    });
    expect(blindHitAfterBackfill.sessions.some((s) => s.id === legacySessionId)).toBe(true);

    // 4. Real Crypto-Shredding: wipes salt & blind hashes, keeps ciphertext & KPIs, NEVER 500s!
    const shredRes = await reqJson<{ shredded: boolean; dekStatus: string }>(
      'POST',
      `/internal/chat/sessions/${legacySessionId}/crypto-shred`,
      {
        body: { reason: 'Hủy khóa PII theo NĐ 13/2023 cho phiên legacy sau backfill' },
        headers: {
          'x-actor-id': 'sa-shred',
          'x-actor-roles': Role.SUPER_ADMIN,
          'x-mfa-verified': 'true',
          'x-audit-log-id': 'aud-dod4-shred-01',
        },
      },
    );
    expect(shredRes.status).toBe(200);
    expect(shredRes.json.data!.shredded).toBe(true);
    expect(shredRes.json.data!.dekStatus).toBe(ChatSessionDekStatus.SHREDDED);

    const shreddedSessRaw = await db.query<{
      session_code: string;
      session_key_salt: string | null;
      session_blind_hashes: string[];
      crypto_shredded_at: string | Date | null;
      last_message_preview: string | null;
      last_message_preview_enc: string | null;
      title: string;
      title_enc: string | null;
      csat_up_count: number;
    }>(
      `SELECT session_code, session_key_salt, session_blind_hashes, crypto_shredded_at,
              last_message_preview, last_message_preview_enc, title, title_enc, csat_up_count
       FROM chat_sessions WHERE id = $1`,
      [legacySessionId],
    );
    const sRaw = shreddedSessRaw.rows[0]!;
    expect(sRaw.session_key_salt).toBeNull();
    expect(sRaw.session_blind_hashes).toEqual([]);
    expect(sRaw.crypto_shredded_at).not.toBeNull();
    expect(sRaw.last_message_preview).toBe('');
    expect(sRaw.last_message_preview_enc).toBeNull();
    expect(sRaw.title).toBe(sRaw.session_code);
    expect(sRaw.title_enc).toBeNull();
    expect(Number(sRaw.csat_up_count)).toBe(1); // anonymous KPI preserved!

    const shreddedMsgsRaw = await db.query<{
      content_redacted: string;
      content_enc: string | null;
      search_blind_hashes: string[];
      pii_masked_types_jsonb: unknown;
      rag_status: string;
    }>(
      `SELECT content_redacted, content_enc, search_blind_hashes, pii_masked_types_jsonb, rag_status
       FROM chat_messages WHERE session_id = $1 ORDER BY seq_no ASC`,
      [legacySessionId],
    );
    expect(shreddedMsgsRaw.rows[0]?.content_redacted).toBe('');
    expect(shreddedMsgsRaw.rows[0]?.content_enc?.startsWith(CHAT_PAYLOAD_ENC_PREFIX)).toBe(true); // ciphertext intact & irrecoverable!
    expect(shreddedMsgsRaw.rows[0]?.search_blind_hashes).toEqual([]);
    expect(shreddedMsgsRaw.rows[0]?.pii_masked_types_jsonb).toEqual(['PHONE']);
    expect(shreddedMsgsRaw.rows[1]?.rag_status).toBe('HIT');

    // API reads after shred NEVER 500 -> return Vietnamese placeholder
    const detailAfterShred = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/admin/sessions/${legacySessionId}`,
      { headers: { 'x-actor-id': 'sa-shred', 'x-actor-roles': Role.SUPER_ADMIN } },
    );
    expect(detailAfterShred.status).toBe(200);
    expect(detailAfterShred.json.data!.session.lastMessagePreview).toBe(
      CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
    );
    expect(
      detailAfterShred.json.data!.messages.every(
        (m) => m.contentRedacted === CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
      ),
    ).toBe(true);

    // Integrity audit after shred returns CRYPTO_SHREDDED cleanly (200, no 500)
    const auditAfterShred = await reqJson<ChatSessionIntegrityAuditDto>(
      'GET',
      `/internal/chatbot/admin/sessions/${legacySessionId}/integrity-audit`,
      { headers: { 'x-actor-id': 'sa-shred', 'x-actor-roles': Role.SUPER_ADMIN } },
    );
    expect(auditAfterShred.status).toBe(200);
    expect(auditAfterShred.json.data!.valid).toBe(false);
    expect(auditAfterShred.json.data!.cryptoShredded).toBe(true);
    expect(auditAfterShred.json.data!.reason).toBe(
      ChatIntegrityChainReason.CRYPTO_SHREDDED,
    );

    // Blind search no longer matches shredded session
    const searchAfterShred = await app.chatSessionService.listSessions({
      search: 'ORD2025000111',
      includeInternalWhispers: true,
    });
    expect(searchAfterShred.sessions.some((s) => s.id === legacySessionId)).toBe(false);

    // 5. 90-day RetentionScheduler job performs chunked 4-table Crypto-Shredding (sessions, messages, attachments, dossiers)
    const oldGuest = `guest_ret90_${randomUUID().slice(0, 8)}`;
    const oldSess = (
      await reqJson<{ session: ChatSessionDTO }>(
        'POST',
        '/internal/chatbot/storefront/sessions',
        { body: { guestSessionId: oldGuest }, headers: { 'x-guest-session-id': oldGuest } },
      )
    ).json.data!.session;
    const nonPiiTurn = await reqJson<{ userMessage: ChatMessageDTO }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${oldSess.id}/messages`,
      {
        body: { message: 'Đơn cũ quá hạn 90 ngày ORD-2025-909090', guestSessionId: oldGuest },
        headers: { 'x-guest-session-id': oldGuest },
      },
    );
    // Single-pass encryption check: message without raw PII does NOT double-encrypt content_encrypted_ref
    const nonPiiRaw = await db.query<{
      content_enc: string | null;
      content_encrypted_ref: string | null;
    }>(
      `SELECT content_enc, content_encrypted_ref FROM chat_messages WHERE id = $1`,
      [nonPiiTurn.json.data!.userMessage.id],
    );
    expect(nonPiiRaw.rows[0]?.content_enc?.startsWith(CHAT_PAYLOAD_ENC_PREFIX)).toBe(true);
    expect(nonPiiRaw.rows[0]?.content_encrypted_ref).toBeNull();

    // Seed attachment + dispute dossier with plaintext transcript/OCR leftovers before retention runs
    await db.query(
      `INSERT INTO chat_receipt_attachments (
         id, session_id, attachment_type, order_code, minio_bucket, minio_object_key,
         mime_type, byte_size, phash_hex, ocr_extracted_jsonb, verified_order_context_json
       ) VALUES ($1, $2, 'BANK_RECEIPT', 'ORD-2025-909090', 'atelier-private-tryon', 'receipts/old.png',
                 'image/png', 1024, '1122334455667788', '{"rawVietQr":"000201_SECRET_STK"}'::jsonb, '{"buyerPhone":"0909998887"}'::jsonb)`,
      [`att_ret90_${randomUUID().slice(0, 8)}`, oldSess.id],
    );
    const dosId = `dos_ret90_${randomUUID().slice(0, 8)}`;
    await db.query(
      `INSERT INTO chat_dispute_dossiers (
         id, dossier_code, session_id, source_platform, order_code, external_order_sn,
         payload_sha256, hmac_signature_hex, dossier_jsonb, generated_by_user_id
       ) VALUES ($1, $2, $3, 'WEB_STOREFRONT', 'ORD-2025-909090', 'EXT-909090',
                 $4, $5, $6::jsonb, 'staff_01')`,
      [
        dosId,
        `DOS-20250101-${randomUUID().slice(0, 6).toUpperCase()}`,
        oldSess.id,
        'a'.repeat(64),
        'b'.repeat(64),
        JSON.stringify({
          orderCode: 'ORD-2025-909090',
          transcriptEntries: [{ seqNo: 1, contentRedacted: 'Nội dung tranh chấp nhạy cảm ORD-2025-909090' }],
        }),
      ],
    );

    const retentionRes = await app.chatSessionService.runPiiRetentionJob(
      new Date(Date.now() + 92 * 24 * 60 * 60 * 1000),
    );
    expect(retentionRes.anonymizedSessions).toBeGreaterThanOrEqual(1);

    const retRow = await db.query<{
      session_key_salt: string | null;
      crypto_shredded_at: string | Date | null;
      session_blind_hashes: string[];
      user_id: string | null;
      verified_order_context_jsonb: unknown;
    }>(
      `SELECT session_key_salt, crypto_shredded_at, session_blind_hashes, user_id, verified_order_context_jsonb
       FROM chat_sessions WHERE id = $1`,
      [oldSess.id],
    );
    expect(retRow.rows[0]?.session_key_salt).toBeNull();
    expect(retRow.rows[0]?.crypto_shredded_at).not.toBeNull();
    expect(retRow.rows[0]?.session_blind_hashes).toEqual([]);
    expect(retRow.rows[0]?.user_id).toBeNull();
    expect(retRow.rows[0]?.verified_order_context_jsonb).toBeNull();

    const scrubbedAtt = await db.query<{
      order_code: string | null;
      ocr_extracted_jsonb: Record<string, unknown>;
      verified_order_context_json: unknown;
      minio_object_key: string;
    }>(
      `SELECT order_code, ocr_extracted_jsonb, verified_order_context_json, minio_object_key
       FROM chat_receipt_attachments WHERE session_id = $1`,
      [oldSess.id],
    );
    expect(scrubbedAtt.rows[0]?.order_code).toBeNull();
    expect(scrubbedAtt.rows[0]?.ocr_extracted_jsonb).toEqual({});
    expect(scrubbedAtt.rows[0]?.verified_order_context_json).toBeNull();
    expect(scrubbedAtt.rows[0]?.minio_object_key).toBe('__SHREDDED__');

    const scrubbedDos = await db.query<{
      order_code: string | null;
      dossier_jsonb: { orderCode: string | null; transcriptEntries: Array<{ contentRedacted: string }> };
    }>(
      `SELECT order_code, dossier_jsonb FROM chat_dispute_dossiers WHERE id = $1`,
      [dosId],
    );
    expect(scrubbedDos.rows[0]?.order_code).toBeNull();
    expect(scrubbedDos.rows[0]?.dossier_jsonb.orderCode).toBeNull();
    expect(scrubbedDos.rows[0]?.dossier_jsonb.transcriptEntries[0]?.contentRedacted).toBe(
      CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
    );
  });

  // ===========================================================================
  // DoD 5: INTERNAL_WHISPER Zero-Leak (Storefront Reads + Search), Fail-Closed Prod & 0 Transactional DB
  // ===========================================================================
  it('DoD 5: isolates INTERNAL_WHISPER from Storefront reads & Storefront search, enforces fail-closed production 3-key boot, and preserves transactionalDbConnections === 0', async () => {
    const guestId = `guest_dod5_${randomUUID().slice(0, 8)}`;
    const secretWhisperKeyword = 'MATMAWHISPER991188';
    const publicKeyword = 'ao khoac tweed kem';

    const created = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      { body: { guestSessionId: guestId }, headers: { 'x-guest-session-id': guestId } },
    );
    const sessionId = created.json.data!.session.id;

    await reqJson('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: `Mình muốn hỏi về ${publicKeyword} size M`,
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });

    await app.chatSessionService.appendInternalWhisperPair({
      sessionId,
      actorId: 'staff_iso_01',
      promptText: `@TryVibe AI phân tích nội bộ ${secretWhisperKeyword}`,
      whisperMetadata: {
        internalAnalysisVi: `Ghi chú nội bộ chỉ nhân viên xem ${secretWhisperKeyword}`,
        orderSnapshotCard: null,
        policyCheckResult: null,
        stockAvailabilityItems: [],
        suggestedCustomerReplyVi: 'Mẫu áo khoác tweed kem size M hiện còn sẵn ạ.',
        citations: [],
        aiMutedPreserved: true,
        mentionedOrderCodes: [],
        visibilityLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
      },
    });

    // Storefront detail read returns ZERO whisper messages & ZERO whisperMetadata
    const sfDetail = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/storefront/sessions/${sessionId}`,
      { headers: { 'x-guest-session-id': guestId } },
    );
    expect(sfDetail.status).toBe(200);
    expect(
      sfDetail.json.data!.messages.every(
        (m) => m.visibility !== ChatMessageVisibility.INTERNAL_WHISPER,
      ),
    ).toBe(true);
    expect(sfDetail.json.data!.messages.every((m) => !m.whisperMetadata)).toBe(true);
    expect(JSON.stringify(sfDetail.json.data!)).not.toContain(secretWhisperKeyword);

    // Storefront search (`includeInternalWhispers: false`) MUST NOT match whisper keyword!
    const sfSearchWhisper = await app.chatSessionService.listSessions({
      channel: ChatChannel.STOREFRONT,
      guestSessionId: guestId,
      search: secretWhisperKeyword,
      includeInternalWhispers: false,
    });
    expect(sfSearchWhisper.sessions).toHaveLength(0);

    // Storefront search DOES match public keyword!
    const sfSearchPublic = await app.chatSessionService.listSessions({
      channel: ChatChannel.STOREFRONT,
      guestSessionId: guestId,
      search: publicKeyword,
      includeInternalWhispers: false,
    });
    expect(sfSearchPublic.sessions.some((s) => s.id === sessionId)).toBe(true);

    // Admin search (`includeInternalWhispers: true`) DOES match whisper keyword!
    const adminSearchWhisper = await app.chatSessionService.listSessions({
      search: secretWhisperKeyword,
      includeInternalWhispers: true,
    });
    expect(adminSearchWhisper.sessions.some((s) => s.id === sessionId)).toBe(true);

    // Fail-closed production check for the 3 chat storage crypto keys
    expect(() =>
      createChatCryptoEngineFromConfig(
        {},
        {
          NODE_ENV: 'production',
          CHAT_STORAGE_MASTER_KEY: 'a'.repeat(64),
          // missing CHAT_INTEGRITY_HMAC_SECRET & CHAT_BLIND_INDEX_SECRET
        },
      ),
    ).toThrow(/Fail-closed production startup error/);

    // Verify transactionalDbConnections === 0 on /health
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      metadata?: { transactionalDbConnections?: number };
      transactionalDbConnections?: number;
    };
    expect(
      healthJson.metadata?.transactionalDbConnections ??
        healthJson.transactionalDbConnections,
    ).toBe(0);
  });
});
