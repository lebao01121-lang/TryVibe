import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ALL_POLICY_RAG_RULE_CARD_IDS,
  ATELIER_RAG_KNOWLEDGE_DOCS,
  isPgliteMissingRelfilenodeError,
} from '@atelier/ai-harness';
import {
  ChatAttachmentType,
  ChatImageProofCategory,
  ChatProofViewLevel,
  ChatSessionStatus,
  OrderReturnEligibilityReason,
  ReceiptForensicsVerdict,
  ReceiptOcrMode,
  Role,
  VerifiedOrderProofMatchedBy,
  type ChatSessionDetailDTO,
  type InternalChatRealtimeEvent,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import { IN_FLIGHT_USER_CHAT_OP_TTL_MS } from './chat-session-service.js';
import {
  DEFAULT_RAG_DOCUMENTS_SNAPSHOT_REL_PATH,
  loadConfig,
  resolveDefaultRagSnapshotPath,
} from './config.js';
import { isPgliteOrPostgresCorruptionError } from './db-error-sanitizer.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

describe('Stage 3 / DoD 5 & DoD 6 — MCP Copilot Dual-Tier Proof Storage, Normalized attachments_jsonb & Crypto-Shred Guardrails', () => {
  const testDataDir = resolve(
    import.meta.dirname,
    '../../../.project-data/tmp',
    `dual-tier-proof-spec-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'dual-tier-proof-test-secret';
  const piiSecret = 'dual-tier-proof-kek-secret';
  const emittedEvents: InternalChatRealtimeEvent[] = [];

  const testReceiptAmountVnd = 285 * 10_000;

  let app: McpCopilotApp;
  let baseUrl: string;

  const matchedOrderContext: VerifiedOrderProofContext = {
    matched: true,
    matchedBy: VerifiedOrderProofMatchedBy.RECEIPT_NUMBER,
    matchedReference: 'BL-2026-000128',
    orderCode: 'ORD-2026-008821',
    receiptNumber: 'BL-2026-000128',
    orderStatus: 'DELIVERED',
    paymentStatus: 'PAID',
    grandTotalVnd: testReceiptAmountVnd,
    extractedAmountVnd: testReceiptAmountVnd,
    amountMatched: true,
    amountDiffVnd: 0,
    paidAt: '2026-12-18T08:00:00.000Z',
    deliveredAt: '2026-12-19T10:00:00.000Z',
    loyaltyTier: 'GOLD',
    returnPolicy: {
      windowDays: 14,
      daysSinceDelivery: 1,
      remainingReturnDays: 13,
      hasFlashSaleOrRestrictedItem: false,
      eligible: true,
      reasonCode: OrderReturnEligibilityReason.ELIGIBLE,
      eligibleItemCount: 1,
      totalRemainingReturnableQty: 1,
      summaryVi: 'Đơn hàng đủ điều kiện đổi trả trong hạn 14 ngày.',
    },
    items: [
      {
        orderItemId: 'oi_dod5_01',
        productId: 'prod_silk_shirt_01',
        productName: 'Áo sơ mi lụa tơ tằm TryVibe',
        skuCode: 'TV-SS26-101',
        variantLabel: 'Kem / M',
        size: 'M',
        color: 'Kem',
        qty: 1,
        cancelledQty: 0,
        existingRmaQty: 0,
        remainingReturnableQty: 1,
        isReturnable: true,
        unitPriceVnd: testReceiptAmountVnd,
      },
    ],
    appliedRuleIds: ['RULE_PROOF_VALIDATION', 'RULE_RETURN_EXCHANGE_POLICY'],
    checkedAt: '2026-12-20T09:00:00.000Z',
  };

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
      success: boolean;
      data?: T;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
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
      success: boolean;
      data?: T;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
    return { status: res.status, json };
  }

  async function createGuestSession(guestId: string): Promise<string> {
    const res = await reqJson<{ session: { id: string } }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: { guestSessionId: guestId },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(res.status).toBe(201);
    return res.json.data!.session.id;
  }

  beforeAll(async () => {
    mkdirSync(testDataDir, { recursive: true });
    const baseCfg = loadConfig();
    app = createMcpCopilotServer(
      {
        ...baseCfg,
        port: 0,
        host: '127.0.0.1',
        bffUrl: 'http://127.0.0.1:1',
        redisUrl: 'redis://127.0.0.1:1',
        ragVectorDatabaseUrl: '',
        ragDataDirRoot: testDataDir,
        ragDbName: 'rag_vector_db_dual_tier_proof',
        ollamaOfflineMode: true,
        internalServiceSecret: internalSecret,
        piiEncryptionSecret: piiSecret,
        piiRetentionIntervalMs: 0,
      },
      {
        disableHttpRealtimeCallback: true,
        lifecycleSweepIntervalMs: 0,
        onRealtimeEvent: (ev) => {
          emittedEvents.push(ev);
        },
      },
    );

    await app.ragService.initPersistence();
    for (const doc of ATELIER_RAG_KNOWLEDGE_DOCS.filter((d) =>
      d.id.startsWith('RULE_'),
    )) {
      await app.ragService.createDocument({
        id: doc.id,
        title: doc.title,
        content: doc.content,
        category: doc.category ?? doc.domain,
        domain: doc.domain,
        sourceUri: doc.sourceUri,
        metadata: doc.metadata,
        updatedBy: 'dual-tier-proof-seed',
      });
    }

    await new Promise<void>((resolveListen) => {
      app.server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await app.close();
    rmSync(testDataDir, { recursive: true, force: true });
  });

  it('keeps transactionalDbConnections === 0 on /ready while persisting dual-tier proof metadata', async () => {
    const res = await fetch(`${baseUrl}/ready`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data?: { transactionalDbConnections?: number };
      transactionalDbConnections?: number;
    };
    const count =
      body.data?.transactionalDbConnections ?? body.transactionalDbConnections;
    expect(count).toBe(0);
  });

  it('persists dual-tier PAYMENT_OR_RECEIPT_PROOF keys, normalized attachments_jsonb, strips original keys from realtime broadcasts, and dual-purges on crypto-shred', async () => {
    const guestId = `guest_dod5_${randomUUID().slice(0, 8)}`;
    const sessionId = await createGuestSession(guestId);
    const attId = `att_proof_${randomUUID().slice(0, 8)}`;
    const redactedKey = `chat-receipts/${sessionId}/${attId}.png`;
    const originalKey = `chat-proofs/original/${sessionId}/${attId}.webp`;
    const dotToken =
      '550e8400-e29b-41d4-a716-446655440000.a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00';

    emittedEvents.length = 0;

    const attachRes = await reqJson<{
      attachment: Record<string, unknown>;
      message: { id: string; attachments?: Array<Record<string, unknown>> };
      session: { status: string; aiMuted: boolean };
    }>('POST', `/internal/chat/sessions/${encodeURIComponent(sessionId)}/attachments`, {
      headers: { 'x-guest-session-id': guestId },
      body: {
        attachmentId: attId,
        attachmentType: ChatAttachmentType.AUTO,
        imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
        piiRedacted: true,
        redactedRegions: ['PHONE', 'ADDRESS', 'BANK_ACCOUNT_PREFIX'],
        redactedFields: ['PHONE', 'ADDRESS', 'BANK_ACCOUNT_PREFIX'],
        isIncompleteOrCropped: false,
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: redactedKey,
        redactedUrl: `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attId)}/image`,
        originalPrivateBucket: 'atelier-documents',
        originalPrivateObjectKey: originalKey,
        viewLevel: ChatProofViewLevel.FULL_UNREDACTED,
        mimeType: 'image/png',
        byteSize: 42_100,
        phashHex: 'a1b2c3d4e5f60718',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        extractedAmountVnd: testReceiptAmountVnd,
        ocrAmountVnd: testReceiptAmountVnd,
        extractedOrderCode: 'ORD-2026-008821',
        matchedOrderCode: 'ORD-2026-008821',
        reconciliationDiffVnd: 0,
        redactedBoxCount: 3,
        forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
        extractedReferences: {
          orderCodes: ['ORD-2026-008821'],
          compactOrderCodes: ['ORD2026008821'],
          receiptNumbers: ['BL-2026-000128'],
          compactReceiptNumbers: ['BL2026000128'],
          einvoiceNumbers: [],
          compactEinvoiceNumbers: [],
          receiptVerifyTokens: [dotToken],
          verificationShortCodes: ['TV-HMAC-A9F2C-8B41-2026'],
          transferContentSnippet: 'TT ORD-2026-008821 BL-2026-000128',
          extractedAmountVnd: testReceiptAmountVnd,
        },
        verifiedOrderContext: matchedOrderContext,
      },
    });

    expect(attachRes.status).toBe(201);
    const createdAtt = attachRes.json.data!.attachment;
    const messageId = attachRes.json.data!.message.id;

    expect(createdAtt.attachmentId).toBe(attId);
    expect(createdAtt.category).toBe(ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF);
    expect(createdAtt.originalPrivateBucket).toBe('atelier-documents');
    expect(createdAtt.originalPrivateObjectKey).toBe(originalKey);
    expect(createdAtt.redactedUrl).toBe(
      `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attId)}/image`,
    );
    expect(createdAtt.viewLevel).toBe(ChatProofViewLevel.FULL_UNREDACTED);
    expect(createdAtt.hasOriginalProof).toBe(true);

    // Direct PGlite verification: `redacted_url` & `view_level` columns are persisted on `chat_receipt_attachments`
    const db = await app.ragService.getRagDbClient();
    const rawDbAtt = await db.query<{
      redacted_url: string | null;
      view_level: string | null;
      original_private_object_key: string | null;
      original_private_bucket: string | null;
    }>(
      `SELECT redacted_url, view_level, original_private_object_key, original_private_bucket
       FROM chat_receipt_attachments
       WHERE id = $1`,
      [attId],
    );
    expect(rawDbAtt.rows[0]?.redacted_url).toBe(
      `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attId)}/image`,
    );
    expect(rawDbAtt.rows[0]?.view_level).toBe(ChatProofViewLevel.FULL_UNREDACTED);
    expect(rawDbAtt.rows[0]?.original_private_object_key).toBe(originalKey);
    expect(rawDbAtt.rows[0]?.original_private_bucket).toBe('atelier-documents');
    expect(createdAtt.isIncompleteOrCropped).toBe(false);
    expect(createdAtt.ocrAmountVnd).toBe(testReceiptAmountVnd);
    expect(createdAtt.matchedOrderCode).toBe('ORD-2026-008821');
    expect(createdAtt.reconciliationDiffVnd).toBe(0);
    expect(createdAtt.redactedFields).toEqual(['PHONE', 'ADDRESS', 'BANK_ACCOUNT_PREFIX']);
    expect(createdAtt.extractedOrderRefs).toEqual(
      expect.arrayContaining([
        'ORD-2026-008821',
        'BL-2026-000128',
        'TV-HMAC-A9F2C-8B41-2026',
      ]),
    );
    expect(String(createdAtt.badgeLabelVi)).toContain('Khớp 0₫');

    // Realtime broadcast MUST strip originalPrivateObjectKey while preserving hasOriginalProof
    expect(emittedEvents.length).toBeGreaterThanOrEqual(1);
    const firstBroadcastPayload = emittedEvents[0]!.payload as Record<string, unknown>;
    const broadcastAtt = firstBroadcastPayload.attachment as Record<string, unknown>;
    expect(broadcastAtt.originalPrivateObjectKey).toBeNull();
    expect(broadcastAtt.originalPrivateBucket).toBeNull();
    expect(broadcastAtt.viewLevel).toBe(ChatProofViewLevel.PARTIAL_STAFF_REDACTED);
    expect(broadcastAtt.hasOriginalProof).toBe(true);
    expect(JSON.stringify(emittedEvents)).not.toContain(originalKey);

    // Lookup by (sessionId, attId) AND by (messageId, attachmentIdx=0)
    const getBySessionAtt = await reqJson<{
      attachment: Record<string, unknown>;
      minioBucket: string;
      minioObjectKey: string;
      originalPrivateBucket: string | null;
      originalPrivateObjectKey: string | null;
    }>(
      'GET',
      `/internal/chat/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attId)}`,
      {
        headers: {
          'x-actor-id': 'admin_super_01',
          'x-actor-roles': Role.SUPER_ADMIN,
        },
      },
    );
    expect(getBySessionAtt.status).toBe(200);
    expect(getBySessionAtt.json.data!.minioObjectKey).toBe(redactedKey);
    expect(getBySessionAtt.json.data!.originalPrivateBucket).toBe('atelier-documents');
    expect(getBySessionAtt.json.data!.originalPrivateObjectKey).toBe(originalKey);

    const getByMsgIdx = await reqJson<{
      sessionId: string;
      messageId: string;
      attachmentIdx: number;
      originalPrivateBucket: string | null;
      originalPrivateObjectKey: string | null;
    }>(
      'GET',
      `/internal/chat/messages/${encodeURIComponent(messageId)}/attachments/0`,
      {
        headers: {
          'x-actor-id': 'admin_super_01',
          'x-actor-roles': Role.SUPER_ADMIN,
        },
      },
    );
    expect(getByMsgIdx.status).toBe(200);
    expect(getByMsgIdx.json.data!.sessionId).toBe(sessionId);
    expect(getByMsgIdx.json.data!.originalPrivateObjectKey).toBe(originalKey);

    // Verify getSessionDetail returns normalized message.attachments item
    const detailRes = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/admin/sessions/${encodeURIComponent(sessionId)}`,
      {
        headers: {
          'x-actor-id': 'admin_super_01',
          'x-actor-roles': Role.SUPER_ADMIN,
        },
      },
    );
    expect(detailRes.status).toBe(200);
    const userMsgWithAtt = detailRes.json.data!.messages.find((m) => m.id === messageId);
    expect(userMsgWithAtt?.attachments?.length).toBe(1);
    const msgAtt = userMsgWithAtt!.attachments![0] as unknown as Record<string, unknown>;
    expect(msgAtt.attachmentId).toBe(attId);
    expect(msgAtt.category).toBe(ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF);
    expect(typeof msgAtt.redactedUrl).toBe('string');
    expect(String(msgAtt.redactedUrl)).toContain(attId);
    expect(msgAtt.originalPrivateObjectKey).toBe(originalKey);
    expect(msgAtt.isIncompleteOrCropped).toBe(false);
    expect(msgAtt.reconciliationDiffVnd).toBe(0);

    // Crypto-Shred returns BOTH attachmentObjectKeys AND originalPrivateObjectKeys and scrubs DB + messages!
    const shredRes = await reqJson<{
      shredded: boolean;
      dekStatus: string;
      purgedAttachmentCount: number;
      attachmentObjectKeys: string[];
      originalPrivateObjectKeys: string[];
    }>('POST', `/internal/chat/sessions/${encodeURIComponent(sessionId)}/crypto-shred`, {
      headers: {
        'x-actor-id': 'admin_super_01',
        'x-actor-roles': Role.SUPER_ADMIN,
      },
      body: {
        actorId: 'admin_super_01',
        actorRoles: [Role.SUPER_ADMIN],
        mfaVerified: true,
        auditLogId: `audit_shred_${randomUUID().slice(0, 8)}`,
        reason: 'Khách hàng yêu cầu xóa toàn bộ dữ liệu chứng từ phiên chat',
        purgeReceiptImages: true,
      },
    });
    expect(shredRes.status).toBe(200);
    expect(shredRes.json.data!.shredded).toBe(true);
    expect(shredRes.json.data!.attachmentObjectKeys).toEqual([redactedKey]);
    expect(shredRes.json.data!.originalPrivateObjectKeys).toEqual([originalKey]);

    const shreddedDbAtt = await db.query<{
      redacted_url: string | null;
      view_level: string | null;
      original_private_object_key: string | null;
    }>(
      `SELECT redacted_url, view_level, original_private_object_key
       FROM chat_receipt_attachments
       WHERE id = $1`,
      [attId],
    );
    expect(shreddedDbAtt.rows[0]?.redacted_url).toBeNull();
    expect(shreddedDbAtt.rows[0]?.view_level).toBe(ChatProofViewLevel.LEGACY_REDACTED_ONLY);
    expect(shreddedDbAtt.rows[0]?.original_private_object_key).toBeNull();

    // Subsequent attachment fetch returns 410 Gone, and session detail no longer holds originalKey
    const afterShredAtt = await reqJson(
      'GET',
      `/internal/chat/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attId)}`,
      {
        headers: {
          'x-actor-id': 'admin_super_01',
          'x-actor-roles': Role.SUPER_ADMIN,
        },
      },
    );
    expect(afterShredAtt.status).toBe(410);

    const detailAfterShred = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/admin/sessions/${encodeURIComponent(sessionId)}`,
      {
        headers: {
          'x-actor-id': 'admin_super_01',
          'x-actor-roles': Role.SUPER_ADMIN,
        },
      },
    );
    expect(JSON.stringify(detailAfterShred.json.data)).not.toContain(originalKey);
    expect(JSON.stringify(detailAfterShred.json.data)).not.toContain(redactedKey);
  });

  it('forces originalPrivateObjectKey === null on SENSITIVE_ID_CARD, cites RULE_PROOF_VALIDATION, and keeps session ACTIVE & ai_muted === false when asking about an order', async () => {
    const guestId = `guest_cccd_${randomUUID().slice(0, 8)}`;
    const sessionId = await createGuestSession(guestId);
    const attId = `att_cccd_${randomUUID().slice(0, 8)}`;

    const attachRes = await reqJson<{
      attachment: Record<string, unknown>;
      assistantMessage?: {
        contentRedacted: string;
        ragCitations: Array<{ sourceId: string }>;
      };
      session: { status: string; aiMuted: boolean };
      autoEscalated: boolean;
    }>('POST', `/internal/chat/sessions/${encodeURIComponent(sessionId)}/attachments`, {
      headers: { 'x-guest-session-id': guestId },
      body: {
        attachmentId: attId,
        attachmentType: ChatAttachmentType.AUTO,
        imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
        piiRedacted: true,
        redactedRegions: ['CARD_SURFACE', 'QR_ID', 'PORTRAIT_FACE', 'ID_NUMBER'],
        detectedRotationDeg: 180,
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sessionId}/${attId}.png`,
        // Even if an upstream caller mistakenly passes originalPrivateObjectKey or FULL_UNREDACTED, MCP MUST force NULL & PARTIAL_STAFF_REDACTED!
        originalPrivateBucket: 'atelier-documents',
        originalPrivateObjectKey: `chat-proofs/original/${sessionId}/${attId}.webp`,
        viewLevel: ChatProofViewLevel.FULL_UNREDACTED,
        mimeType: 'image/png',
        byteSize: 19_800,
        phashHex: '1122334455667788',
        exifSuspicious: false,
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        redactedBoxCount: 4,
        forensicsVerdict: ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
      },
    });

    expect(attachRes.status).toBe(201);
    expect(attachRes.json.data!.autoEscalated).toBe(false);
    expect(attachRes.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(attachRes.json.data!.session.aiMuted).toBe(false);
    expect(attachRes.json.data!.attachment.originalPrivateObjectKey).toBeNull();
    expect(attachRes.json.data!.attachment.originalPrivateBucket).toBeNull();
    expect(attachRes.json.data!.attachment.viewLevel).toBe(
      ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
    );
    expect(attachRes.json.data!.attachment.hasOriginalProof).toBe(false);
    expect(attachRes.json.data!.attachment.isIncompleteOrCropped).toBe(false);
    expect(
      attachRes.json.data!.assistantMessage?.ragCitations.map((c) => c.sourceId),
    ).toContain('RULE_PROOF_VALIDATION');

    // Follow-up customer message asking about their order MUST also stay ACTIVE (ai_muted = false)
    const msgRes = await reqJson<{
      session: { status: string; aiMuted: boolean };
      handoverTriggered?: boolean;
      autoEscalated?: boolean;
    }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        headers: { 'x-guest-session-id': guestId },
        body: {
          guestSessionId: guestId,
          message: 'Kiểm tra giúp tôi ảnh trên là đơn hàng nào vậy shop?',
        },
      },
    );
    expect(msgRes.status).toBe(200);
    expect(
      Boolean(msgRes.json.data!.handoverTriggered ?? msgRes.json.data!.autoEscalated),
    ).toBe(false);
    expect(msgRes.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(msgRes.json.data!.session.aiMuted).toBe(false);
  });

  it('defaults RAG snapshot path to .project-data/backups/rag-documents-snapshot.json, enforces single-flight base/1/... auto-heal, and honors inFlightUserChatOps 45s TTL yield', async () => {
    // 1. Default `.project-data/backups/rag-documents-snapshot.json` resolution + override
    expect(DEFAULT_RAG_DOCUMENTS_SNAPSHOT_REL_PATH).toBe(
      '.project-data/backups/rag-documents-snapshot.json',
    );
    const devCfg = loadConfig({ NODE_ENV: 'development' });
    expect(devCfg.ragSnapshotPath?.replace(/\\/g, '/')).toMatch(
      /\/\.project-data\/backups\/rag-documents-snapshot\.json$/,
    );

    const prodDefaultSnap = resolveDefaultRagSnapshotPath({
      NODE_ENV: 'production',
    });
    expect(prodDefaultSnap.replace(/\\/g, '/')).toMatch(
      /\/\.project-data\/backups\/rag-documents-snapshot\.json$/,
    );

    const customOverridePath = join(testDataDir, 'nested-backups', 'rag-documents-snapshot.json');
    const overrideCfg = loadConfig({
      NODE_ENV: 'test',
      RAG_DOCUMENTS_SNAPSHOT_PATH: customOverridePath,
    });
    expect(overrideCfg.ragSnapshotPath).toBe(resolve(customOverridePath));

    // 2. `isPgliteMissingRelfilenodeError` integration & single-flight Step 2 auto-heal
    const relfilenodeErr = new Error(
      'error: could not open file "base/1/16811": No such file or directory',
    );
    expect(isPgliteMissingRelfilenodeError(relfilenodeErr)).toBe(true);
    expect(isPgliteOrPostgresCorruptionError(relfilenodeErr)).toBe(true);

    const isolatedHealDir = join(testDataDir, 'single-flight-heal');
    const isolatedSnapPath = join(isolatedHealDir, 'backups', 'rag-documents-snapshot.json');
    const isolatedRecoveryDir = join(isolatedHealDir, 'recovery');
    const healApp = createMcpCopilotServer(
      {
        ...loadConfig({
          NODE_ENV: 'test',
          RAG_PGLITE_DATA_DIR: isolatedHealDir,
          RAG_DB_NAME: 'rag_vector_db_single_flight_heal',
          RAG_DOCUMENTS_SNAPSHOT_PATH: isolatedSnapPath,
          RAG_PGDATA_RECOVERY_DIR: isolatedRecoveryDir,
          RAG_AUTO_SEED_ON_STARTUP: 'true',
          INTERNAL_SERVICE_SECRET: internalSecret,
          CHAT_PII_ENCRYPTION_KEY: piiSecret,
        }),
        port: 0,
        host: '127.0.0.1',
        bffUrl: 'http://127.0.0.1:1',
        redisUrl: 'redis://127.0.0.1:1',
        ollamaOfflineMode: true,
        piiRetentionIntervalMs: 0,
      },
      {
        disableHttpRealtimeCallback: true,
        lifecycleSweepIntervalMs: 0,
      },
    );

    try {
      // Concurrent callers share 1 single-flight `storeInitPromise` and auto-create `backups/`
      const [, persistedOk, dbClient] = await Promise.all([
        healApp.ensureHydrated(),
        healApp.ragService.initPersistence(),
        healApp.ragService.getRagDbClient(),
      ]);
      const docsBefore = await healApp.ragService.listDocuments({
        includeInactive: false,
      });
      expect(persistedOk).toBe(true);
      expect(dbClient).toBeDefined();
      expect(docsBefore.map((d) => d.id)).toEqual(
        expect.arrayContaining([...ALL_POLICY_RAG_RULE_CARD_IDS]),
      );
      expect(existsSync(isolatedSnapPath)).toBe(true);

      // Concurrent `verifyAndHealChatbotTables` calls during `base/1/16811` recovery share single-flight heal
      const execSpy = vi
        .spyOn(dbClient, 'exec')
        .mockRejectedValue(relfilenodeErr);
      try {
        const [healA, healB] = await Promise.all([
          healApp.ragService.verifyAndHealChatbotTables({
            triggerError: relfilenodeErr,
          }),
          healApp.ragService.verifyAndHealChatbotTables({
            triggerError: relfilenodeErr,
          }),
        ]);
        expect(healA.healthy).toBe(true);
        expect(healA.step).toBe('STEP2_REBUILD_FROM_SNAPSHOT');
        expect(healB).toEqual(healA);
      } finally {
        execSpy.mockRestore();
      }

      const docsAfterHeal = await healApp.ragService.listDocuments({
        includeInactive: false,
      });
      expect(docsAfterHeal.map((d) => d.id)).toEqual(
        expect.arrayContaining([...ALL_POLICY_RAG_RULE_CARD_IDS]),
      );
    } finally {
      await healApp.close();
    }

    // 3. `inFlightUserChatOps` 45_000 ms (45s) TTL + cooperative yield in scheduler & legacy backfill
    expect(IN_FLIGHT_USER_CHAT_OP_TTL_MS).toBe(45_000);
    const t0 = Date.now();
    const releaseOp = app.chatSessionService.beginInFlightUserChatOp(t0);
    try {
      expect(app.chatSessionService.getActiveInFlightUserChatOpsCount(t0 + 1_000)).toBe(1);
      expect(app.chatSessionService.getActiveInFlightUserChatOpsCount(t0 + 44_999)).toBe(1);

      const tickWhileBusy = await app.chatLifecycleScheduler.runPeriodicTick(t0 + 1_000);
      expect(tickWhileBusy.yielded).toBe(true);

      const backfillWhileBusy = await app.chatSessionService.backfillLegacyPlaintextChats(5);
      expect(backfillWhileBusy.skippedBusy).toBe(true);

      // Auto-expires strictly past 45_000 ms TTL even if releaseOp was not yet invoked
      expect(
        app.chatSessionService.getActiveInFlightUserChatOpsCount(
          t0 + IN_FLIGHT_USER_CHAT_OP_TTL_MS + 1,
        ),
      ).toBe(0);
    } finally {
      releaseOp();
    }
  });
});
