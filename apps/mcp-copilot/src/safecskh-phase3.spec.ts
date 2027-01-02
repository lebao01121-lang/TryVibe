import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ATELIER_RAG_KNOWLEDGE_DOCS,
  CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI,
} from '@atelier/ai-harness';
import {
  CHAT_SOCKET_EVENTS,
  ChatAttachmentType,
  ChatSenderType,
  ChatSessionDekStatus,
  ChatSessionStatus,
  HTTP_HEADERS,
  ReceiptForensicsVerdict,
  ReceiptOcrMode,
  Role,
  type ChatHandoverSummaryCard,
  type ChatReceiptAttachment,
  type InternalChatRealtimeEvent,
  type OrderPaymentReconciliation,
} from '@atelier/contracts';
import {
  decryptPiiContent,
  encryptPiiContent,
  hammingDistance64Hex,
} from './chat-session-service.js';
import { loadConfig } from './config.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

describe('SafeCSKH Phase 3A — Per-Session DEK Crypto-Shred, One-Way Handover, Receipt Forensics & Scoped Reconciliation (PGlite)', () => {
  const testDataDir = resolve(
    process.cwd(),
    '../../.project-data/tmp',
    `safecskh-p3-spec-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'safecskh-p3-internal-secret';
  const piiSecret = 'safecskh-p3-kek-secret';
  const emittedEvents: InternalChatRealtimeEvent[] = [];

  let mockBffServer: Server;
  let mockBffUrl: string;
  const mockBffCalls: Array<{
    url: string;
    headers: Record<string, string | string[] | undefined>;
  }> = [];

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
    json: { success: boolean; data?: T; error?: { code?: string; message?: string; details?: Record<string, unknown> } };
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
      success: boolean;
      data?: T;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
    return { status: res.status, json };
  }

  beforeAll(async () => {
    mkdirSync(testDataDir, { recursive: true });

    // Local mock BFF responding to `/bff/v1/storefront/chat/orders/:code/reconcile`
    mockBffServer = createServer((req, res) => {
      mockBffCalls.push({ url: req.url ?? '', headers: req.headers });
      const match = /^\/bff\/v1\/storefront\/chat\/orders\/([^/]+)\/reconcile/.exec(
        req.url ?? '',
      );
      if (match) {
        const orderCode = decodeURIComponent(match[1]).toUpperCase();
        const payload: OrderPaymentReconciliation = {
          orderCode,
          orderStatus: 'PENDING_PAYMENT',
          paymentMethod: 'VIETQR',
          paymentStatus: 'PAID',
          expectedAmountVnd: 1_950_000,
          paidAmountVnd: 1_950_000,
          discrepancyVnd: 0,
          isLatePaymentNeedsRefund: false,
          sepaySyncedNow: true,
          rmaSummary: { count: 0, latestStatus: null },
          recommendedAction: 'Đơn hàng đã thanh toán đủ qua SePay/VietQR và đang chuyển xử lý.',
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: payload }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } }));
    });
    await new Promise<void>((resolveListen) => {
      mockBffServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const bffAddr = mockBffServer.address() as AddressInfo;
    mockBffUrl = `http://127.0.0.1:${bffAddr.port}`;

    const baseCfg = loadConfig();
    app = createMcpCopilotServer(
      {
        ...baseCfg,
        port: 0,
        host: '127.0.0.1',
        bffUrl: mockBffUrl,
        ragVectorDatabaseUrl: '',
        ragDataDirRoot: testDataDir,
        ragDbName: 'rag_vector_db_safecskh_p3',
        ollamaOfflineMode: true,
        internalServiceSecret: internalSecret,
        piiEncryptionSecret: piiSecret,
        piiRetentionIntervalMs: 0,
      },
      {
        disableHttpRealtimeCallback: true,
        onRealtimeEvent: (ev) => {
          emittedEvents.push(ev);
        },
      },
    );

    await app.ragService.initPersistence();
    for (const doc of ATELIER_RAG_KNOWLEDGE_DOCS) {
      await app.ragService.createDocument({
        id: doc.id,
        title: doc.title,
        content: doc.content,
        category: doc.category ?? doc.domain,
        domain: doc.domain,
        sourceUri: doc.sourceUri,
        metadata: doc.metadata,
        updatedBy: 'safecskh-p3-seed',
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
    await new Promise<void>((resolveClose) => {
      mockBffServer.close(() => resolveClose());
    });
    await app.ragService.close().catch(() => undefined);
    rmSync(testDataDir, { recursive: true, force: true });
  });

  it('encrypts new messages with aes256gcm:v2 per-session DEK, keeps v1 backward-compatible, and crypto-shreds DEK cleanly', async () => {
    const guestId = `guest_dek_${randomUUID().slice(0, 8)}`;
    const created = await reqJson<{ session: { id: string } }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      { body: { guestSessionId: guestId }, headers: { 'x-guest-session-id': guestId } },
    );
    expect(created.status).toBe(201);
    const sessionId = created.json.data!.session.id;

    // Send a message containing STK + BANK_BALANCE + phone
    const rawPiiMsg =
      'Cho hỏi đơn của tôi, SĐT 0912345678, STK TCB 19036548291012, SD hiện tại: 45.200.000đ';
    const turn = await reqJson<{
      userMessage: { id: string; contentRedacted: string; piiMaskedTypes: string[] };
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: { message: rawPiiMsg, guestSessionId: guestId },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(turn.status).toBe(200);
    expect(turn.json.data!.userMessage.contentRedacted).toContain('[REDACTED_BALANCE]');
    expect(turn.json.data!.userMessage.contentRedacted).toContain('[REDACTED_BANK_ACCOUNT]');
    expect(turn.json.data!.userMessage.contentRedacted).toContain('[REDACTED_PHONE]');
    expect(turn.json.data!.userMessage.piiMaskedTypes).toEqual(
      expect.arrayContaining(['PHONE', 'BANK_ACCOUNT', 'BANK_BALANCE']),
    );

    // Verify DB stores aes256gcm:v2 ciphertext + ACTIVE chat_session_deks row
    const db = await app.ragService.getRagDbClient();
    const rawRowRes = await db.query<{ content_encrypted_ref: string }>(
      `SELECT content_encrypted_ref FROM chat_messages WHERE id = $1`,
      [turn.json.data!.userMessage.id],
    );
    expect(rawRowRes.rows[0]?.content_encrypted_ref.startsWith('aes256gcm:v2:')).toBe(true);

    // Insert a legacy aes256gcm:v1 message to confirm backward-compatible unmasking
    const legacyV1Ref = encryptPiiContent('Legacy v1 SĐT 0987654321', piiSecret);
    expect(decryptPiiContent(legacyV1Ref, piiSecret)).toBe('Legacy v1 SĐT 0987654321');
    const legacyMsgId = `msg_legacy_${randomUUID().slice(0, 8)}`;
    await db.query(
      `INSERT INTO chat_messages (
         id, session_id, seq_no, sender_type, sender_id,
         content_redacted, content_encrypted_ref, pii_masked_types_jsonb, created_at
       ) VALUES ($1, $2, 99, 'USER', $3, 'Legacy v1 SĐT [REDACTED_PHONE]', $4, '["PHONE"]'::jsonb, NOW())`,
      [legacyMsgId, sessionId, guestId, legacyV1Ref],
    );

    // SUPER_ADMIN + 2FA unmask decrypts BOTH v2 (per-session DEK) and v1 (legacy KEK)
    const unmaskBefore = await reqJson<{
      messages: Array<{ id: string; contentUnmasked: string | null; anonymized: boolean }>;
    }>('POST', `/internal/chatbot/admin/sessions/${sessionId}/unmask-pii`, {
      body: {
        actorId: 'usr_super_admin',
        actorRoles: [Role.SUPER_ADMIN],
        mfaVerified: true,
        auditLogId: 'aud_unmask_before_01',
        reason: 'Kiểm tra đối soát PII trước khi hủy khóa',
      },
      headers: {
        'x-actor-id': 'usr_super_admin',
        'x-actor-roles': Role.SUPER_ADMIN,
        'x-mfa-verified': 'true',
      },
    });
    expect(unmaskBefore.status).toBe(200);
    const v2Decrypted = unmaskBefore.json.data!.messages.find(
      (m) => m.id === turn.json.data!.userMessage.id,
    );
    const v1Decrypted = unmaskBefore.json.data!.messages.find((m) => m.id === legacyMsgId);
    expect(v2Decrypted?.contentUnmasked).toBe(rawPiiMsg);
    expect(v1Decrypted?.contentUnmasked).toBe('Legacy v1 SĐT 0987654321');

    // Non-SUPER_ADMIN cannot crypto-shred -> 403
    const deniedShred = await reqJson(
      'POST',
      `/internal/chat/sessions/${sessionId}/crypto-shred`,
      {
        body: {
          reason: 'Yêu cầu xóa khóa không đủ quyền',
          mfaVerified: true,
          auditLogId: 'aud_denied_01',
        },
        headers: {
          'x-actor-id': 'usr_order_staff',
          'x-actor-roles': Role.ORDER_STAFF,
          'x-mfa-verified': 'true',
        },
      },
    );
    expect(deniedShred.status).toBe(403);

    // SUPER_ADMIN + 2FA + x-audit-log-id executes Crypto-Shredding
    const shredRes = await reqJson<{
      sessionId: string;
      shredded: boolean;
      dekStatus: string;
      shreddedAt: string;
      auditLogId: string;
      attachmentObjectKeys: string[];
    }>('POST', `/internal/chat/sessions/${sessionId}/crypto-shred`, {
      body: {
        reason: 'Khách yêu cầu hủy dữ liệu nhạy cảm theo NĐ 13/2023',
        purgeReceiptImages: true,
      },
      headers: {
        'x-actor-id': 'usr_super_admin',
        'x-actor-roles': Role.SUPER_ADMIN,
        'x-mfa-verified': 'true',
        'x-audit-log-id': 'aud_shred_01',
      },
    });
    expect(shredRes.status).toBe(200);
    expect(shredRes.json.data!.shredded).toBe(true);
    expect(shredRes.json.data!.dekStatus).toBe(ChatSessionDekStatus.SHREDDED);
    expect(shredRes.json.data!.auditLogId).toBe('aud_shred_01');

    // Verify DEK + session salt wiped: unmask returns null/anonymized & shredded placeholder,
    // while anonymous PII category KPI metadata (`piiMaskedTypes`) stays preserved.
    const unmaskAfter = await reqJson<{
      messages: Array<{
        id: string;
        contentRedacted: string;
        contentUnmasked: string | null;
        anonymized: boolean;
        piiMaskedTypes: string[];
      }>;
    }>('POST', `/internal/chatbot/admin/sessions/${sessionId}/unmask-pii`, {
      body: {
        actorId: 'usr_super_admin',
        actorRoles: [Role.SUPER_ADMIN],
        mfaVerified: true,
        auditLogId: 'aud_unmask_after_01',
        reason: 'Xác minh không thể giải mã sau crypto-shredding',
      },
      headers: {
        'x-actor-id': 'usr_super_admin',
        'x-actor-roles': Role.SUPER_ADMIN,
        'x-mfa-verified': 'true',
      },
    });
    expect(unmaskAfter.status).toBe(200);
    const shreddedMsg = unmaskAfter.json.data!.messages.find(
      (m) => m.id === turn.json.data!.userMessage.id,
    );
    expect(shreddedMsg?.contentUnmasked).toBeNull();
    expect(shreddedMsg?.anonymized).toBe(true);
    expect(shreddedMsg?.contentRedacted).toBe(CHAT_CRYPTO_SHREDDED_PLACEHOLDER_VI);
    expect(shreddedMsg?.piiMaskedTypes).toEqual(
      expect.arrayContaining(['PHONE', 'BANK_ACCOUNT', 'BANK_BALANCE']),
    );
  });

  it('keeps ESCALATED_TO_HUMAN resumable (aiMuted=false) until agent takeover, locks sensitive disputes one-way on AGENT_HANDLING (409 on release-to-ai), builds Auto Summary Card, and keeps styling sessions releasable', async () => {
    // --- A. Sensitive payment/refund dispute -> waiting ESCALATED_TO_HUMAN, then one-way lock + hard AI mute upon agent takeover ---
    const guestSensitive = `guest_sens_${randomUUID().slice(0, 8)}`;
    const sensCreated = await reqJson<{ session: { id: string } }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      { body: { guestSessionId: guestSensitive }, headers: { 'x-guest-session-id': guestSensitive } },
    );
    const sensId = sensCreated.json.data!.session.id;

    // Customer sends message about VietQR payment issue then requests handover
    await reqJson('POST', `/internal/chatbot/storefront/sessions/${sensId}/messages`, {
      body: {
        message: 'Tôi đã chuyển khoản VietQR cho đơn ORD-2026-009001 nhưng bị trừ tiền chưa cập nhật',
        guestSessionId: guestSensitive,
      },
      headers: { 'x-guest-session-id': guestSensitive },
    });

    const handoverRes = await reqJson<{
      session: {
        status: string;
        aiMuted: boolean;
        customerCanResumeAi?: boolean;
        handoverLockedOneWay: boolean;
        handoverLockReason: string | null;
        handoverSummary: ChatHandoverSummaryCard | null;
      };
      handoverSummary: ChatHandoverSummaryCard;
    }>('POST', `/internal/chatbot/storefront/sessions/${sensId}/handover`, {
      body: {
        guestSessionId: guestSensitive,
        reason: 'Khiếu nại chuyển khoản VietQR bị trừ tiền chưa xác nhận',
      },
      headers: { 'x-guest-session-id': guestSensitive },
    });
    expect(handoverRes.status).toBe(200);
    expect(handoverRes.json.data!.session.status).toBe(ChatSessionStatus.ESCALATED_TO_HUMAN);
    // Smart Handover waiting state: aiMuted = false & customerCanResumeAi = true until agent takeover!
    expect(handoverRes.json.data!.session.aiMuted).toBe(false);
    expect(handoverRes.json.data!.session.customerCanResumeAi).toBe(true);
    expect(handoverRes.json.data!.session.handoverLockedOneWay).toBe(false);
    expect(handoverRes.json.data!.session.handoverSummary?.orderCode).toBe('ORD-2026-009001');
    expect(
      handoverRes.json.data!.session.handoverSummary?.suggestedPolicies.length,
    ).toBeGreaterThanOrEqual(1);
    expect(handoverRes.json.data!.session.handoverSummary?.draftAgentReply.length).toBeGreaterThan(
      20,
    );

    // Policy suggestions endpoint returns grounded suggestions & draft reply for ORDER_STAFF
    const policyRes = await reqJson<{
      sessionId: string;
      suggestedPolicies: unknown[];
      draftAgentReply: string;
    }>('GET', `/internal/chat/sessions/${sensId}/policy-suggestions`, {
      headers: { 'x-actor-id': 'staff-01', 'x-actor-roles': Role.ORDER_STAFF },
    });
    expect(policyRes.status).toBe(200);
    expect(policyRes.json.data!.sessionId).toBe(sensId);
    expect(policyRes.json.data!.suggestedPolicies.length).toBeGreaterThanOrEqual(1);
    expect(policyRes.json.data!.draftAgentReply.length).toBeGreaterThan(20);

    // Agent takes over sensitive payment dispute -> officially locks AI (aiMuted = true) & one-way lock!
    const sensTakeover = await reqJson<{
      session: { status: string; aiMuted: boolean; handoverLockedOneWay: boolean; customerCanResumeAi?: boolean };
    }>('POST', `/internal/chatbot/admin/sessions/${sensId}/takeover`, {
      body: { agentId: 'staff-01', reason: 'Tiếp quản đối soát VietQR' },
      headers: { 'x-actor-id': 'staff-01', 'x-actor-roles': Role.ORDER_STAFF },
    });
    expect(sensTakeover.status).toBe(200);
    expect(sensTakeover.json.data!.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
    expect(sensTakeover.json.data!.session.aiMuted).toBe(true);
    expect(sensTakeover.json.data!.session.customerCanResumeAi).toBe(false);
    expect(sensTakeover.json.data!.session.handoverLockedOneWay).toBe(true);

    // Next user message while AGENT_HANDLING -> 0 LLM calls (Hard AI Mute!)
    const handleChatSpy = vi.spyOn(app.orchestrator, 'handleChat');
    const postEscTurn = await reqJson<{ aiMuted: boolean; skippedLlm: boolean; assistantMessage: unknown }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${sensId}/messages`,
      {
        body: { message: 'Alo có ai hỗ trợ không ạ?', guestSessionId: guestSensitive },
        headers: { 'x-guest-session-id': guestSensitive },
      },
    );
    expect(postEscTurn.status).toBe(200);
    expect(postEscTurn.json.data!.aiMuted).toBe(true);
    expect(postEscTurn.json.data!.skippedLlm).toBe(true);
    expect(postEscTurn.json.data!.assistantMessage).toBeNull();
    expect(handleChatSpy).toHaveBeenCalledTimes(0);
    handleChatSpy.mockRestore();

    // release-to-ai on locked dispute session after takeover -> 409 HANDOVER_LOCKED_ONE_WAY
    const lockedRelease = await reqJson(
      'POST',
      `/internal/chatbot/admin/sessions/${sensId}/release-to-ai`,
      {
        body: { reason: 'Thử trả lại cho AI' },
        headers: { 'x-actor-id': 'staff-01', 'x-actor-roles': Role.ORDER_STAFF },
      },
    );
    expect(lockedRelease.status).toBe(409);
    expect(lockedRelease.json.error?.code).toBe('HANDOVER_LOCKED_ONE_WAY');

    // --- B. Non-sensitive styling session -> still releasable via release-to-ai ---
    const guestStyle = `guest_style_${randomUUID().slice(0, 8)}`;
    const styleCreated = await reqJson<{ session: { id: string } }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      { body: { guestSessionId: guestStyle }, headers: { 'x-guest-session-id': guestStyle } },
    );
    const styleId = styleCreated.json.data!.session.id;

    const styleHandover = await reqJson<{
      session: { aiMuted: boolean; handoverLockedOneWay: boolean; customerCanResumeAi?: boolean };
    }>('POST', `/internal/chatbot/storefront/sessions/${styleId}/handover`, {
      body: { guestSessionId: guestStyle, reason: 'Muốn hỏi stylist chọn màu váy dự tiệc' },
      headers: { 'x-guest-session-id': guestStyle },
    });
    expect(styleHandover.status).toBe(200);
    expect(styleHandover.json.data!.session.aiMuted).toBe(false);
    expect(styleHandover.json.data!.session.customerCanResumeAi).toBe(true);
    expect(styleHandover.json.data!.session.handoverLockedOneWay).toBe(false);

    const styleRelease = await reqJson<{ session: { status: string; aiMuted: boolean } }>(
      'POST',
      `/internal/chatbot/admin/sessions/${styleId}/release-to-ai`,
      {
        body: { reason: 'Đã tư vấn xong màu váy' },
        headers: { 'x-actor-id': 'staff-01', 'x-actor-roles': Role.ORDER_STAFF },
      },
    );
    expect(styleRelease.status).toBe(200);
    expect(styleRelease.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(styleRelease.json.data!.session.aiMuted).toBe(false);
  });

  it('detects DUPLICATE_RECEIPT (pHash Hamming <= 6), AMOUNT_MISMATCH, EXIF_SUSPICIOUS without auto-escalating on upload and exposes forensicsAlerts on explicit handover', async () => {
    expect(hammingDistance64Hex('ff00aa5511223344', 'ff00aa5511223344')).toBe(0);
    expect(hammingDistance64Hex('ff00aa5511223344', 'ff00aa5511223347')).toBe(2);

    // Session 1: clean baseline receipt (pHash = 1234567890abcdef)
    const g1 = `guest_rcpt1_${randomUUID().slice(0, 8)}`;
    const s1 = (
      await reqJson<{ session: { id: string } }>('POST', '/internal/chatbot/storefront/sessions', {
        body: { guestSessionId: g1 },
        headers: { 'x-guest-session-id': g1 },
      })
    ).json.data!.session.id;

    const cleanRes = await reqJson<{
      attachment: ChatReceiptAttachment;
      autoEscalated: boolean;
      session: { status: string; aiMuted: boolean; handoverLockedOneWay: boolean };
    }>('POST', `/internal/chat/sessions/${s1}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-2026-001001',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${s1}/att1.png`,
        mimeType: 'image/png',
        byteSize: 42_000,
        phashHex: '1234567890abcdef',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        ocrExtracted: {
          detectedAmountVnd: 1_950_000,
          detectedOrderCode: 'ORD-2026-001001',
          detectedBankName: 'Vietcombank',
          detectedTxRef: 'FT263510001111',
          maskedAccountHints: ['****1012'],
        },
        redactedBoxCount: 2,
        expectedAmountVnd: 1_950_000,
        guestSessionId: g1,
      },
      headers: { 'x-guest-session-id': g1 },
    });
    expect(cleanRes.status).toBe(201);
    expect(cleanRes.json.data!.attachment.forensicsVerdict).toBe(ReceiptForensicsVerdict.CLEAN);
    // Smart Handover: image upload NEVER auto-escalates or locks AI!
    expect(cleanRes.json.data!.autoEscalated).toBe(false);
    expect(cleanRes.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(cleanRes.json.data!.session.handoverLockedOneWay).toBe(false);
    expect(cleanRes.json.data!.session.aiMuted).toBe(false);

    // Session 2: DUPLICATE_RECEIPT (2-bit diff -> Hamming = 2 <= 6)
    const g2 = `guest_rcpt2_${randomUUID().slice(0, 8)}`;
    const s2 = (
      await reqJson<{ session: { id: string } }>('POST', '/internal/chatbot/storefront/sessions', {
        body: { guestSessionId: g2 },
        headers: { 'x-guest-session-id': g2 },
      })
    ).json.data!.session.id;

    const dupRes = await reqJson<{
      attachment: ChatReceiptAttachment;
      autoEscalated: boolean;
      session: { status: string; aiMuted: boolean };
    }>('POST', `/internal/chat/sessions/${s2}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        orderCode: 'ORD-2026-001002',
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${s2}/att2.png`,
        mimeType: 'image/png',
        byteSize: 41_500,
        phashHex: '1234567890abcdec', // xor with ...ef = 0x3 -> Hamming distance 2!
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        ocrExtracted: { detectedAmountVnd: 1_950_000 },
        redactedBoxCount: 2,
        expectedAmountVnd: 1_950_000,
        guestSessionId: g2,
      },
      headers: { 'x-guest-session-id': g2 },
    });
    expect(dupRes.status).toBe(201);
    expect(dupRes.json.data!.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.DUPLICATE_RECEIPT,
    );
    expect(dupRes.json.data!.attachment.phashHammingDistance).toBe(2);
    expect(dupRes.json.data!.attachment.duplicateOfAttachmentId).toBe(
      cleanRes.json.data!.attachment.id,
    );
    expect(dupRes.json.data!.attachment.duplicateOfOrderCode).toBe('ORD-2026-001001');
    expect(dupRes.json.data!.autoEscalated).toBe(false);
    expect(dupRes.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);

    // Explicit handover on s2 populates HIGH risk & forensicsAlerts on handoverSummary
    const dupHandover = await reqJson<{ handoverSummary: ChatHandoverSummaryCard | null }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${s2}/handover`,
      {
        body: { guestSessionId: g2, reason: 'Nhờ kiểm tra biên lai chuyển khoản đơn ORD-2026-001002' },
        headers: { 'x-guest-session-id': g2 },
      },
    );
    expect(dupHandover.status).toBe(200);
    expect(dupHandover.json.data!.handoverSummary?.riskLevel).toBe('HIGH');
    expect(dupHandover.json.data!.handoverSummary?.forensicsAlerts.length).toBeGreaterThanOrEqual(1);

    // Session 3: AMOUNT_MISMATCH (distinct pHash, detected 1,500,000 vs expected 1,950,000)
    const g3 = `guest_rcpt3_${randomUUID().slice(0, 8)}`;
    const s3 = (
      await reqJson<{ session: { id: string } }>('POST', '/internal/chatbot/storefront/sessions', {
        body: { guestSessionId: g3 },
        headers: { 'x-guest-session-id': g3 },
      })
    ).json.data!.session.id;

    const mismatchRes = await reqJson<{ attachment: ChatReceiptAttachment }>(
      'POST',
      `/internal/chat/sessions/${s3}/attachments`,
      {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          orderCode: 'ORD-2026-001003',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${s3}/att3.png`,
          mimeType: 'image/png',
          byteSize: 38_000,
          phashHex: 'ff00ff00aa55aa55',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          ocrExtracted: { detectedAmountVnd: 1_500_000 },
          redactedBoxCount: 2,
          expectedAmountVnd: 1_950_000,
          guestSessionId: g3,
        },
        headers: { 'x-guest-session-id': g3 },
      },
    );
    expect(mismatchRes.status).toBe(201);
    expect(mismatchRes.json.data!.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.AMOUNT_MISMATCH,
    );
    expect(mismatchRes.json.data!.attachment.amountDiscrepancyVnd).toBe(-450_000);

    // Session 4: EXIF_SUSPICIOUS (distinct pHash, amount matches, Photoshop EXIF flag)
    const g4 = `guest_rcpt4_${randomUUID().slice(0, 8)}`;
    const s4 = (
      await reqJson<{ session: { id: string } }>('POST', '/internal/chatbot/storefront/sessions', {
        body: { guestSessionId: g4 },
        headers: { 'x-guest-session-id': g4 },
      })
    ).json.data!.session.id;

    const exifRes = await reqJson<{ attachment: ChatReceiptAttachment }>(
      'POST',
      `/internal/chat/sessions/${s4}/attachments`,
      {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          orderCode: 'ORD-2026-001004',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${s4}/att4.png`,
          mimeType: 'image/png',
          byteSize: 39_000,
          phashHex: '00ff00ff55aa55aa',
          exifSuspicious: true,
          exifFlags: ['EDITING_SOFTWARE:PHOTOSHOP'],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          ocrExtracted: { detectedAmountVnd: 1_950_000 },
          redactedBoxCount: 2,
          expectedAmountVnd: 1_950_000,
          guestSessionId: g4,
        },
        headers: { 'x-guest-session-id': g4 },
      },
    );
    expect(exifRes.status).toBe(201);
    expect(exifRes.json.data!.attachment.forensicsVerdict).toBe(
      ReceiptForensicsVerdict.EXIF_SUSPICIOUS,
    );

    // GET attachment metadata + GET /internal/chat/sessions/:id ownership check
    const getAtt = await reqJson<{
      attachment: ChatReceiptAttachment;
      minioBucket: string;
      minioObjectKey: string;
    }>('GET', `/internal/chat/sessions/${s4}/attachments/${exifRes.json.data!.attachment.id}`, {
      headers: { 'x-guest-session-id': g4 },
    });
    expect(getAtt.status).toBe(200);
    expect(getAtt.json.data!.minioObjectKey).toBe(`chat-receipts/${s4}/att4.png`);

    // Wrong guest cannot read another session's attachment -> 403
    const crossGuestAtt = await reqJson(
      'GET',
      `/internal/chat/sessions/${s4}/attachments/${exifRes.json.data!.attachment.id}`,
      { headers: { 'x-guest-session-id': g1 } },
    );
    expect(crossGuestAtt.status).toBe(403);

    // Realtime HANDOVER_REQUESTED event emitted with handoverSummary
    expect(
      emittedEvents.some(
        (ev) =>
          ev.sessionId === s2 &&
          ev.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED &&
          Boolean((ev.payload as { handoverSummary?: unknown }).handoverSummary),
      ),
    ).toBe(true);
  });

  it('enforces reconcile_order_payment_status Guest Scope Lock (blocks cross-order mismatch without calling BFF) and succeeds for matching verifiedOrderCode', async () => {
    mockBffCalls.length = 0;

    // 1. Direct executor Defense-in-Depth: mismatched orderCode -> GUEST_ORDER_SCOPE_MISMATCH with 0 BFF calls!
    const blockedRes = await app.executors.reconcileOrderPaymentStatus(
      { orderCode: 'ORD-KHAC-9999' },
      {
        userId: 'guest_scope_01',
        bearerToken: '',
        roles: [Role.CUSTOMER],
        guestSessionId: 'guest_scope_01',
        guestOrderToken: 'signed.guest.token',
        verifiedOrderCode: 'ORD-2026-000123',
      },
    );
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.blocked).toBe(true);
    expect(blockedRes.code).toBe('GUEST_ORDER_SCOPE_MISMATCH');
    expect(mockBffCalls.length).toBe(0);

    // 2. Direct executor: matching verifiedOrderCode -> calls BFF with exact x-guest-order-token & x-guest-session-id
    const okRes = await app.executors.reconcileOrderPaymentStatus(
      { orderCode: 'ORD-2026-000123' },
      {
        userId: 'guest_scope_01',
        bearerToken: '',
        roles: [Role.CUSTOMER],
        guestSessionId: 'guest_scope_01',
        guestOrderToken: 'signed.guest.token',
        verifiedOrderCode: 'ORD-2026-000123',
      },
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.blocked).toBe(false);
    expect(okRes.reconciliation?.orderCode).toBe('ORD-2026-000123');
    expect(okRes.reconciliation?.paymentStatus).toBe('PAID');
    expect(mockBffCalls.length).toBe(1);
    expect(mockBffCalls[0]?.headers[HTTP_HEADERS.GUEST_ORDER_TOKEN.toLowerCase()]).toBe(
      'signed.guest.token',
    );
    expect(mockBffCalls[0]?.headers[HTTP_HEADERS.GUEST_SESSION_ID.toLowerCase()]).toBe(
      'guest_scope_01',
    );

    // 3. End-to-end chat turn: Unverified Guest asking about order -> guides to OTP in chat (requiresOrderVerification: true)
    const gUnverified = `guest_otp_prompt_${randomUUID().slice(0, 8)}`;
    const sUnv = (
      await reqJson<{ session: { id: string } }>('POST', '/internal/chatbot/storefront/sessions', {
        body: { guestSessionId: gUnverified },
        headers: { 'x-guest-session-id': gUnverified },
      })
    ).json.data!.session.id;

    const unvTurn = await reqJson<{
      chatResponse: { reply: string; requiresOrderVerification?: boolean };
    }>('POST', `/internal/chatbot/storefront/sessions/${sUnv}/messages`, {
      body: {
        message: 'Kiểm tra giúp tôi đơn hàng ORD-2026-000123 đã thanh toán chưa?',
        guestSessionId: gUnverified,
      },
      headers: { 'x-guest-session-id': gUnverified },
    });
    expect(unvTurn.status).toBe(200);
    expect(unvTurn.json.data!.chatResponse.requiresOrderVerification).toBe(true);
    expect(unvTurn.json.data!.chatResponse.reply).toContain('OTP');

    // 4. End-to-end chat turn: OTP-verified Guest reconciling matching orderCode via headers -> succeeds!
    const gVerified = `guest_otp_ok_${randomUUID().slice(0, 8)}`;
    const sVer = (
      await reqJson<{ session: { id: string } }>('POST', '/internal/chatbot/storefront/sessions', {
        body: { guestSessionId: gVerified },
        headers: { 'x-guest-session-id': gVerified },
      })
    ).json.data!.session.id;

    const verTurn = await reqJson<{
      chatResponse: { reply: string; toolTraces: Array<{ toolName: string; authorized: boolean }> };
    }>('POST', `/internal/chatbot/storefront/sessions/${sVer}/messages`, {
      body: {
        message: 'Đối soát trạng thái thanh toán đơn ORD-2026-000123 giúp tôi',
        guestSessionId: gVerified,
      },
      headers: {
        'x-guest-session-id': gVerified,
        [HTTP_HEADERS.GUEST_ORDER_TOKEN]: 'signed.verified.token',
        [HTTP_HEADERS.VERIFIED_ORDER_CODE]: 'ORD-2026-000123',
      },
    });
    expect(verTurn.status).toBe(200);
    expect(verTurn.json.data!.chatResponse.reply).toContain('ORD-2026-000123');
    expect(verTurn.json.data!.chatResponse.reply).toContain('PAID');
    expect(
      verTurn.json.data!.chatResponse.toolTraces.some(
        (t) => t.toolName === 'reconcile_order_payment_status' && t.authorized,
      ),
    ).toBe(true);
  });

  it('B1 regression: one-way locked session allows takeoverSession, sendHumanAgentReply, and closeSession while ONLY releaseToAi throws 409 HANDOVER_LOCKED_ONE_WAY', async () => {
    const guestId = `guest_b1_lock_${randomUUID().slice(0, 8)}`;
    const created = await reqJson<{ session: { id: string } }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      { body: { guestSessionId: guestId }, headers: { 'x-guest-session-id': guestId } },
    );
    expect(created.status).toBe(201);
    const sessionId = created.json.data!.session.id;

    // Escalate sensitive payment dispute -> waiting ESCALATED_TO_HUMAN (resumable until takeover)
    const handoverRes = await reqJson<{
      session: { status: string; aiMuted: boolean; handoverLockedOneWay: boolean; customerCanResumeAi?: boolean };
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/handover`, {
      body: {
        guestSessionId: guestId,
        reason: 'Khiếu nại chuyển khoản VietQR trùng tiền cần hoàn tiền gấp',
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(handoverRes.status).toBe(200);
    expect(handoverRes.json.data!.session.handoverLockedOneWay).toBe(false);
    expect(handoverRes.json.data!.session.aiMuted).toBe(false);
    expect(handoverRes.json.data!.session.customerCanResumeAi).toBe(true);
    expect(handoverRes.json.data!.session.status).toBe(ChatSessionStatus.ESCALATED_TO_HUMAN);

    const staffHeaders = {
      'x-actor-id': 'staff-b1-01',
      'x-actor-roles': Role.ORDER_STAFF,
      'x-user-name': 'CSKH Lan Anh',
    };

    // 1. takeoverSession MUST succeed on one-way locked session (NOT 409!)
    const takeoverRes = await reqJson<{
      session: {
        status: string;
        aiMuted: boolean;
        assignedAgentId: string | null;
        handoverLockedOneWay: boolean;
      };
    }>('POST', `/internal/chatbot/admin/sessions/${sessionId}/takeover`, {
      body: { reason: 'Tiếp nhận xử lý khiếu nại VietQR' },
      headers: staffHeaders,
    });
    expect(takeoverRes.status).toBe(200);
    expect(takeoverRes.json.data!.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
    expect(takeoverRes.json.data!.session.aiMuted).toBe(true);
    expect(takeoverRes.json.data!.session.assignedAgentId).toBe('staff-b1-01');
    expect(takeoverRes.json.data!.session.handoverLockedOneWay).toBe(true);

    // 2. sendHumanAgentReply MUST succeed on one-way locked session
    const replyRes = await reqJson<{
      session: { status: string; aiMuted: boolean };
      message: { senderType: string; contentRedacted: string };
    }>('POST', `/internal/chatbot/admin/sessions/${sessionId}/reply`, {
      body: { content: 'Em đã kiểm tra đối soát VietQR và đang xử lý hoàn tiền cho anh/chị.' },
      headers: staffHeaders,
    });
    expect(replyRes.status).toBe(200);
    expect(replyRes.json.data!.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
    expect(replyRes.json.data!.message.senderType).toBe(ChatSenderType.HUMAN_AGENT);

    // 3. releaseToAi MUST STILL throw 409 HANDOVER_LOCKED_ONE_WAY
    const releaseRes = await reqJson(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/release-to-ai`,
      {
        body: { reason: 'Không được phép trả phiên khiếu nại lại cho AI' },
        headers: staffHeaders,
      },
    );
    expect(releaseRes.status).toBe(409);
    expect(releaseRes.json.error?.code).toBe('HANDOVER_LOCKED_ONE_WAY');

    // 4. closeSession MUST succeed on one-way locked session (NOT 409!)
    const closeRes = await reqJson<{
      session: { status: string; aiMuted: boolean; handoverLockedOneWay: boolean };
    }>('POST', `/internal/chatbot/admin/sessions/${sessionId}/close`, {
      body: { reason: 'Đã hoàn tất đối soát và hoàn tiền cho khách hàng' },
      headers: staffHeaders,
    });
    expect(closeRes.status).toBe(200);
    expect(closeRes.json.data!.session.status).toBe(ChatSessionStatus.RESOLVED);
    expect(closeRes.json.data!.session.aiMuted).toBe(true);
    expect(closeRes.json.data!.session.handoverLockedOneWay).toBe(true);
  });

  it('M4 regression: repeat shredSessionPiiDek preserves original audit metadata and purgeReceiptImages marks keys __SHREDDED__ with empty imageUrl + 410 on fetch', async () => {
    const guestId = `guest_m4_shred_${randomUUID().slice(0, 8)}`;
    const created = await reqJson<{ session: { id: string } }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      { body: { guestSessionId: guestId }, headers: { 'x-guest-session-id': guestId } },
    );
    expect(created.status).toBe(201);
    const sessionId = created.json.data!.session.id;

    // Attach a bank receipt image to the session
    const originalObjectKey = `chat-receipts/${sessionId}/receipt-m4.png`;
    const attRes = await reqJson<{ attachment: ChatReceiptAttachment }>(
      'POST',
      `/internal/chat/sessions/${sessionId}/attachments`,
      {
        body: {
          attachmentType: ChatAttachmentType.BANK_RECEIPT,
          orderCode: 'ORD-2026-004444',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: originalObjectKey,
          mimeType: 'image/png',
          byteSize: 28_500,
          phashHex: 'aabbccdd11223344',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          ocrExtracted: { detectedAmountVnd: 1_250_000 },
          redactedBoxCount: 1,
          expectedAmountVnd: 1_250_000,
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(attRes.status).toBe(201);
    const attachmentId = attRes.json.data!.attachment.id;
    expect(attRes.json.data!.attachment.imageUrl).toContain(attachmentId);

    // First crypto-shred with purgeReceiptImages: true
    const firstReason = 'Hủy PII theo yêu cầu NĐ 13/2023 lần đầu';
    const shred1 = await reqJson<{
      sessionId: string;
      shredded: boolean;
      dekStatus: string;
      shreddedAt: string;
      purgedAttachmentCount: number;
      attachmentObjectKeys: string[];
    }>('POST', `/internal/chat/sessions/${sessionId}/crypto-shred`, {
      body: {
        reason: firstReason,
        purgeReceiptImages: true,
      },
      headers: {
        'x-actor-id': 'usr_super_admin_first',
        'x-actor-roles': Role.SUPER_ADMIN,
        'x-mfa-verified': 'true',
        'x-audit-log-id': 'aud_m4_shred_1',
      },
    });
    expect(shred1.status).toBe(200);
    expect(shred1.json.data!.shredded).toBe(true);
    expect(shred1.json.data!.dekStatus).toBe(ChatSessionDekStatus.SHREDDED);
    expect(shred1.json.data!.attachmentObjectKeys).toEqual([originalObjectKey]);
    expect(shred1.json.data!.purgedAttachmentCount).toBe(1);
    const firstShreddedAt = shred1.json.data!.shreddedAt;

    // Verify DB row marked __SHREDDED__ and audit metadata recorded
    const db = await app.ragService.getRagDbClient();
    const dekRow1 = await db.query<{
      shredded_at: string | Date;
      shredded_by: string;
      shred_reason: string;
    }>(
      `SELECT shredded_at, shredded_by, shred_reason FROM chat_session_deks WHERE session_id = $1`,
      [sessionId],
    );
    expect(dekRow1.rows[0]?.shredded_by).toBe('usr_super_admin_first');
    expect(dekRow1.rows[0]?.shred_reason).toBe(firstReason);
    const originalDbShreddedAt = new Date(dekRow1.rows[0]!.shredded_at).toISOString();

    const attDbRow = await db.query<{ minio_object_key: string }>(
      `SELECT minio_object_key FROM chat_receipt_attachments WHERE id = $1`,
      [attachmentId],
    );
    expect(attDbRow.rows[0]?.minio_object_key).toBe('__SHREDDED__');

    // Session detail via mapAttachmentRow must expose imageUrl: ''
    const detailAfterShred = await reqJson<{ attachments: ChatReceiptAttachment[] }>(
      'GET',
      `/internal/chat/sessions/${sessionId}`,
      { headers: { 'x-guest-session-id': guestId } },
    );
    expect(detailAfterShred.status).toBe(200);
    const mappedAtt = detailAfterShred.json.data!.attachments.find((a) => a.id === attachmentId);
    expect(mappedAtt?.imageUrl).toBe('');

    // Direct attachment fetch must reject with 410 ATTACHMENT_SHREDDED
    const fetchShreddedAtt = await reqJson(
      'GET',
      `/internal/chat/sessions/${sessionId}/attachments/${attachmentId}`,
      { headers: { 'x-guest-session-id': guestId } },
    );
    expect(fetchShreddedAtt.status).toBe(410);
    expect(fetchShreddedAtt.json.error?.code).toBe('ATTACHMENT_SHREDDED');

    // Wait briefly then invoke crypto-shred a second time with different actor & reason
    await new Promise((r) => setTimeout(r, 25));
    const shred2 = await reqJson<{
      sessionId: string;
      shredded: boolean;
      dekStatus: string;
      shreddedAt: string;
      purgedAttachmentCount: number;
      attachmentObjectKeys: string[];
    }>('POST', `/internal/chat/sessions/${sessionId}/crypto-shred`, {
      body: {
        reason: 'Gọi lại lần 2 tuyệt đối không được ghi đè audit cũ',
        purgeReceiptImages: true,
      },
      headers: {
        'x-actor-id': 'usr_super_admin_second',
        'x-actor-roles': Role.SUPER_ADMIN,
        'x-mfa-verified': 'true',
        'x-audit-log-id': 'aud_m4_shred_2',
      },
    });
    expect(shred2.status).toBe(200);
    expect(shred2.json.data!.shredded).toBe(true);
    expect(shred2.json.data!.shreddedAt).toBe(firstShreddedAt);
    expect(shred2.json.data!.attachmentObjectKeys).toEqual([]);
    expect(shred2.json.data!.purgedAttachmentCount).toBe(0);

    // Original audit metadata in chat_session_deks & chat_sessions MUST be preserved
    const dekRow2 = await db.query<{
      shredded_at: string | Date;
      shredded_by: string;
      shred_reason: string;
    }>(
      `SELECT shredded_at, shredded_by, shred_reason FROM chat_session_deks WHERE session_id = $1`,
      [sessionId],
    );
    expect(dekRow2.rows[0]?.shredded_by).toBe('usr_super_admin_first');
    expect(dekRow2.rows[0]?.shred_reason).toBe(firstReason);
    expect(new Date(dekRow2.rows[0]!.shredded_at).toISOString()).toBe(originalDbShreddedAt);

    const sessionRow2 = await db.query<{ dek_shredded_at: string | Date }>(
      `SELECT dek_shredded_at FROM chat_sessions WHERE id = $1`,
      [sessionId],
    );
    expect(new Date(sessionRow2.rows[0]!.dek_shredded_at).toISOString()).toBe(
      originalDbShreddedAt,
    );
  });
});
