import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ALL_POLICY_RAG_RULE_CARD_IDS,
  DEFAULT_OLLAMA_EMBED_NUM_GPU,
  DEFAULT_OLLAMA_KEEP_ALIVE,
  DEFAULT_OLLAMA_NUM_CTX,
} from '@atelier/ai-harness';
import {
  ChatAttachmentType,
  ChatChannel,
  ChatImageProofCategory,
  ChatSessionStatus,
  OrderReturnEligibilityReason,
  ReceiptForensicsVerdict,
  ReceiptOcrMode,
  Role,
  SmartHandoverTrigger,
  VerifiedOrderProofMatchedBy,
  extractPurchaseReferences,
  type ChatMessageDTO,
  type ChatReceiptAttachment,
  type ChatSessionDTO,
  type InternalChatRealtimeEvent,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import {
  ANTI_STARVATION_BATCH_LIMIT,
  DEFAULT_SWEEP_BATCH_LIMIT,
} from './chat-lifecycle-scheduler.js';
import { IN_FLIGHT_USER_CHAT_OP_TTL_MS } from './chat-session-service.js';
import { loadConfig } from './config.js';
import { analyzeConversationalTurn } from './contextual-nlu-rewriter.js';
import { sanitizeDbErrorForHttp } from './db-error-sanitizer.js';
import { STOREFRONT_SINGLE_SHOT_TIMEOUT_MS } from './orchestrator.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

describe('Contextual NLP, 4 Atomic RULE_* RAG Cards, Self-Heal Snapshot & 3 AI Harness Post-Guards', () => {
  const suiteRootDir = resolve(
    import.meta.dirname,
    '../../../.project-data/tmp',
    `contextual-rag-grounding-${randomUUID().slice(0, 8)}`,
  );
  const ragDataDir = join(suiteRootDir, 'pgdata');
  const snapshotPath = join(suiteRootDir, 'backups', 'rag-documents-snapshot.json');
  const recoveryDir = join(suiteRootDir, 'pgdata-auto-recovery');
  const internalSecret = 'contextual-rag-internal-secret-32chars!';
  const piiSecret = 'contextual-rag-pii-kek-secret-32chars!!';
  const emittedEvents: InternalChatRealtimeEvent[] = [];

  let app: McpCopilotApp;
  let baseUrl: string;

  async function reqJson<T = unknown>(
    method: string,
    path: string,
    options?: {
      body?: unknown;
      headers?: Record<string, string>;
    },
  ): Promise<{ status: number; json: { success: boolean; data?: T; error?: Record<string, unknown> } }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        Connection: 'close',
        'x-internal-secret': internalSecret,
        ...(options?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(options?.headers ?? {}),
      },
      ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const json = (await res.json()) as {
      success: boolean;
      data?: T;
      error?: Record<string, unknown>;
    };
    return { status: res.status, json };
  }

  beforeAll(async () => {
    mkdirSync(ragDataDir, { recursive: true });

    const baseCfg = loadConfig({
      NODE_ENV: 'test',
      BFF_URL: 'http://127.0.0.1:1',
      AI_TRYON_SERVICE_URL: 'http://127.0.0.1:1',
      REDIS_URL: 'redis://127.0.0.1:1',
      MEILISEARCH_HOST: 'http://127.0.0.1:1',
      RAG_PGLITE_DATA_DIR: ragDataDir,
      RAG_DB_NAME: 'rag_vector_db_contextual_spec',
      RAG_DOCUMENTS_SNAPSHOT_PATH: snapshotPath,
      RAG_PGDATA_RECOVERY_DIR: recoveryDir,
      RAG_AUTO_SEED_ON_STARTUP: 'true',
      INTERNAL_SERVICE_SECRET: internalSecret,
      CHAT_PII_ENCRYPTION_KEY: piiSecret,
    });
    baseCfg.ollamaOfflineMode = true;
    baseCfg.piiRetentionIntervalMs = 0;

    app = createMcpCopilotServer(baseCfg, {
      disableHttpRealtimeCallback: true,
      lifecycleSweepIntervalMs: 0,
      onRealtimeEvent: (ev) => {
        emittedEvents.push(ev);
      },
    });

    await app.ensureHydrated();
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()));
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 90_000);

  afterAll(async () => {
    await new Promise<void>((r) => app.server.close(() => r()));
    await app.close();
    rmSync(suiteRootDir, { recursive: true, force: true });
  });

  // ===========================================================================
  // Scenario 1: Vitest Isolation, Auto-Seeded RULE_* Cards & 2-Step Self-Heal Snapshot Restore
  // ===========================================================================
  it('Scenario 1: isolates Vitest PGlite, auto-seeds 4 RULE_* policy cards, writes rag-documents-snapshot.json, and restores Admin edits after Step 2 heap self-heal', async () => {
    expect(DEFAULT_OLLAMA_KEEP_ALIVE).toBe('30m');
    expect(DEFAULT_OLLAMA_NUM_CTX).toBe(4096);
    expect(DEFAULT_OLLAMA_EMBED_NUM_GPU).toBe(0);
    expect(STOREFRONT_SINGLE_SHOT_TIMEOUT_MS).toBe(28_000);

    // Confirm /ready reports seeded RAG documents including all 4 RULE_* cards
    const readyRes = await fetch(`${baseUrl}/ready`, {
      headers: { Connection: 'close' },
    });
    expect(readyRes.status).toBe(200);
    const readyBody = (await readyRes.json()) as {
      ragDocumentsCount: number;
      atomicRuleCards: string[];
    };
    expect(readyBody.ragDocumentsCount).toBeGreaterThanOrEqual(19);
    expect(readyBody.atomicRuleCards).toEqual([...ALL_POLICY_RAG_RULE_CARD_IDS].sort());

    // Admin updates RULE_RETURN_EXCHANGE_POLICY (v2) and creates a custom policy document
    const updatedRule = await app.ragService.updateDocument('RULE_RETURN_EXCHANGE_POLICY', {
      content:
        'Thời hạn đổi size & trả hàng tại TryVibe Fashion Store: tiêu chuẩn 7 ngày (Bronze/Silver) và đặc quyền 14 ngày cho VIP Gold & Diamond tính từ ngày giao hàng thành công (delivered_at), còn nguyên tem mác, chưa qua giặt là. Hàng Flash Sale chỉ đổi mới 1 đổi 1 khi có lỗi nhà sản xuất kèm ảnh chụp vị trí lỗi.',
      updatedBy: 'superadmin@tryvibe.vn',
    });
    expect(updatedRule?.after.version).toBe(2);
    expect(updatedRule?.after.domain).toBe('policy');

    await app.ragService.createDocument({
      id: 'rag_doc_custom_silk_giftbox',
      title: 'Chính sách Hộp Quà Lụa Khắc Tên Miễn Phí Cuối Năm',
      content: 'Đơn hàng từ 3.000.000₫ tại TryVibe Fashion Store được tặng kèm hộp lụa thắt nơ thủ công.',
      domain: 'policy',
      category: 'policy_rma',
      updatedBy: 'superadmin@tryvibe.vn',
    });

    expect(existsSync(snapshotPath)).toBe(true);
    const snapJson = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      documentCount: number;
      documents: Array<{ id: string; version: number }>;
    };
    expect(
      snapJson.documents.some(
        (d) => d.id === 'RULE_RETURN_EXCHANGE_POLICY' && d.version === 2,
      ),
    ).toBe(true);
    expect(
      snapJson.documents.some((d) => d.id === 'rag_doc_custom_silk_giftbox'),
    ).toBe(true);

    // Simulate missing PGlite heap file `base/1/16811` where Step 1 REINDEX fails -> triggers Step 2 quarantine + snapshot restore
    const dbClient = await app.ragService.getRagDbClient();
    const execSpy = vi
      .spyOn(dbClient, 'exec')
      .mockRejectedValue(new Error('could not open file "base/1/16811": No such file or directory'));

    try {
      const healRes = await app.ragService.verifyAndHealChatbotTables({
        triggerError: new Error('could not open file "base/1/16811": No such file or directory'),
      });
      expect(healRes.healthy).toBe(true);
      expect(healRes.healed).toBe(true);
      expect(healRes.step).toBe('STEP2_REBUILD_FROM_SNAPSHOT');
      expect(healRes.quarantinedDir).toBeTruthy();
      expect(existsSync(healRes.quarantinedDir!)).toBe(true);
    } finally {
      execSpy.mockRestore();
    }

    // Verify both Admin's v2 edit and custom doc were restored cleanly from rag-documents-snapshot.json
    const restoredRule = await app.ragService.getDocument('RULE_RETURN_EXCHANGE_POLICY');
    expect(restoredRule?.version).toBe(2);
    expect(restoredRule?.domain).toBe('policy');

    const restoredCustom = await app.ragService.getDocument('rag_doc_custom_silk_giftbox');
    expect(restoredCustom?.title).toContain('Hộp Quà Lụa');

    // Verify raw SQL error shield never leaks `base/1/16811` or `PGlite`
    const sanitized = sanitizeDbErrorForHttp(
      new Error('PGlite error: could not open file "base/1/16811" in pg_catalog'),
    );
    expect(sanitized.statusCode).toBe(503);
    expect(sanitized.safeMessage).not.toContain('base/1/16811');
    expect(sanitized.safeMessage).not.toContain('PGlite');
    expect(sanitized.safeMessage).not.toContain('pg_catalog');
    writeFileSync(join(suiteRootDir, 'marker.txt'), 'ok', 'utf8');
  });

  // ===========================================================================
  // Scenario 2: Multi-Turn NLP Slang & Anaphora + 0% Fake 162cm/52kg + Out-of-RAG Abstention
  // ===========================================================================
  it('Scenario 2: resolves multi-turn Vietnamese slang & anaphora ("áo sơ mi lụa" -> "mẫu đó giặt máy đc ko"), never fabricates 162cm/52kg, and abstains honestly on out-of-RAG 50% promo', async () => {
    const guestId = `guest_nlp_${randomUUID().slice(0, 8)}`;
    const createRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: { guestSessionId: guestId },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(createRes.status).toBe(201);
    const sessionId = createRes.json.data!.session.id;

    // Turn 1: "chào bạn, shop có áo sơ mi lụa không?"
    const turn1 = await reqJson<{
      assistantMessage: ChatMessageDTO;
      session: ChatSessionDTO;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'chào bạn, shop có áo sơ mi lụa không?',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(turn1.status).toBe(200);
    expect(turn1.json.data!.assistantMessage.contentRedacted).not.toContain('base/1/');

    // Direct NLU verification on Turn 2 with Turn 1 history
    const nluCheck = analyzeConversationalTurn('mẫu đó giặt máy đc ko shop?', [
      { role: 'user', content: 'chào bạn, shop có áo sơ mi lụa không?' },
      { role: 'assistant', content: turn1.json.data!.assistantMessage.contentRedacted },
    ]);
    expect(nluCheck.normalizedMessage).toContain('giặt máy được không');
    expect(nluCheck.anaphoraResolved).toBe(true);
    expect(nluCheck.state.activeProductName).toBe('Áo Sơ Mi Lụa');
    expect(nluCheck.state.activeFabric).toBe('lụa');

    // Turn 2 (anaphora + slang): "mẫu đó giặt máy đc ko shop?" -> grounded in silk care (< 30°C / giặt tay)
    const turn2 = await reqJson<{
      assistantMessage: ChatMessageDTO;
      session: ChatSessionDTO;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'mẫu đó giặt máy đc ko shop?',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(turn2.status).toBe(200);
    const reply2 = turn2.json.data!.assistantMessage.contentRedacted;
    expect(reply2).toMatch(/giặt tay|30°C/i);
    expect(
      turn2.json.data!.assistantMessage.ragCitations.some(
        (c) => c.sourceId.includes('rag_doc_07_care_silk_organza'),
      ),
    ).toBe(true);

    // Turn 2b (missing measurements): "mẫu đó mặc sz gì vừa shop?" -> 0% fake 162cm / 52kg!
    const turnSizeMissing = await reqJson<{
      assistantMessage: ChatMessageDTO;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'mẫu đó mặc sz gì vừa shop?',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(turnSizeMissing.status).toBe(200);
    const sizeReply = turnSizeMissing.json.data!.assistantMessage.contentRedacted;
    expect(sizeReply).not.toContain('162cm');
    expect(sizeReply).not.toMatch(/162\s*cm\s*[·•-]\s*52\s*kg/i);
    expect(sizeReply).toMatch(/chiều cao|cân nặng/i);

    // Turn 3 (out-of-RAG): "shop có nhận may đo vest cưới giảm 50% sinh nhật ko?" -> honest abstention, 0% fake 50% promo, 0% ORD-... demand
    const turn3 = await reqJson<{
      assistantMessage: ChatMessageDTO;
      escalated: boolean;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'shop có nhận may đo vest cưới giảm 50% sinh nhật ko?',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(turn3.status).toBe(200);
    const reply3 = turn3.json.data!.assistantMessage.contentRedacted;
    expect(reply3).toMatch(/chưa có thông tin|chưa có chính sách/i);
    expect(reply3).not.toContain('50%');
    expect(reply3).not.toContain('ORD-');
    expect(turn3.json.data!.escalated).toBe(false);
  });

  // ===========================================================================
  // Scenario 3: 0° & 180° SENSITIVE_ID_CARD (CCCD) -> RULE_PROOF_VALIDATION, ACTIVE, aiMuted=false
  // ===========================================================================
  it('Scenario 3: handles both 0° and 180° SENSITIVE_ID_CARD uploads with RULE_PROOF_VALIDATION citation, blurred PII confirmation, ACTIVE status and aiMuted = false', async () => {
    const guestId = `guest_cccd_${randomUUID().slice(0, 8)}`;
    const createRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: { guestSessionId: guestId },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    const sessionId = createRes.json.data!.session.id;

    for (const rotationDeg of [0, 180]) {
      const res = await reqJson<{
        attachment: ChatReceiptAttachment;
        assistantMessage: ChatMessageDTO;
        session: ChatSessionDTO;
        autoEscalated: boolean;
      }>('POST', `/internal/chatbot/sessions/${sessionId}/attachments`, {
        body: {
          attachmentType: ChatAttachmentType.AUTO,
          imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
          piiRedacted: true,
          redactedRegions: ['CCCD_NUMBER', 'CCCD_QR', 'PORTRAIT_FACE'],
          detectedRotationDeg: rotationDeg,
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `chat-receipts/${sessionId}/cccd-${rotationDeg}.jpg`,
          mimeType: 'image/jpeg',
          byteSize: 38_000,
          phashHex: rotationDeg === 0 ? '1111222233334444' : '5555666677778888',
          exifSuspicious: false,
          exifFlags: [],
          ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
          redactedBoxCount: 3,
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      });

      expect(res.status).toBe(201);
      const payload = res.json.data!;
      expect(payload.autoEscalated).toBe(false);
      expect(payload.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(payload.session.aiMuted).toBe(false);
      expect(payload.attachment.detectedRotationDeg).toBe(rotationDeg);
      expect(payload.attachment.piiRedacted).toBe(true);
      expect(payload.assistantMessage.contentRedacted).toContain('tự động làm mờ');
      expect(payload.assistantMessage.contentRedacted).toContain('BL-...');
      expect(
        payload.assistantMessage.ragCitations.some(
          (c) => c.sourceId === 'RULE_PROOF_VALIDATION',
        ),
      ).toBe(true);
    }
  });

  // ===========================================================================
  // Scenario 4: Compact ORD.../BL... Transfer Proof Matching & Amount Discrepancy Rule
  // ===========================================================================
  it('Scenario 4: extracts compact ORD.../BL... transfer references and cites RULE_PROOF_VALIDATION + RULE_ORDER_MISMATCH_TROUBLESHOOTING on amount diff', async () => {
    const refs = extractPurchaseReferences(
      'CHUYEN KHOAN TK *8899 NOI DUNG ORD2026005678 BL2026009911 SO TIEN 1890000',
    );
    expect(
      refs.orderCodes.length + refs.compactOrderCodes.length,
    ).toBeGreaterThanOrEqual(1);
    expect(refs.receiptNumbers.length).toBeGreaterThanOrEqual(1);

    const guestId = `guest_ck_${randomUUID().slice(0, 8)}`;
    const createRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: { guestSessionId: guestId },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    const sessionId = createRes.json.data!.session.id;

    const mismatchOrderCtx = {
      matched: true,
      matchedBy: VerifiedOrderProofMatchedBy.TRANSFER_MEMO,
      matchedReference: 'ORD2026005678',
      orderCode: 'ORD-2026-005678',
      orderStatus: 'DELIVERED',
      paymentStatus: 'PAID',
      grandTotalVnd: 1_890_000,
      extractedAmountVnd: 1_690_000,
      amountMatched: false,
      amountDiffVnd: -200_000,
      paidAt: '2026-12-18T08:00:00.000Z',
      deliveredAt: '2026-12-19T10:00:00.000Z',
      loyaltyTier: 'SILVER',
      returnPolicy: {
        windowDays: 7,
        daysSinceDelivery: 1,
        remainingReturnDays: 6,
        eligible: true,
        reasonCode: OrderReturnEligibilityReason.ELIGIBLE,
        eligibleItemCount: 1,
        totalRemainingReturnableQty: 1,
        summaryVi: 'Đơn hàng còn 6 ngày đổi trả.',
      },
      items: [],
      checkedAt: '2026-12-20T09:00:00.000Z',
    } as VerifiedOrderProofContext;

    const attachRes = await reqJson<{
      assistantMessage: ChatMessageDTO;
      session: ChatSessionDTO;
      autoEscalated: boolean;
    }>('POST', `/internal/chatbot/sessions/${sessionId}/attachments`, {
      body: {
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
        piiRedacted: true,
        redactedRegions: ['BANK_ACCOUNT_PREFIX_MASKED_KEEP_LAST4'],
        extractedReferences: refs,
        verifiedOrderContext: mismatchOrderCtx,
        minioBucket: 'atelier-private-tryon',
        minioObjectKey: `chat-receipts/${sessionId}/vietqr-compact.jpg`,
        mimeType: 'image/jpeg',
        byteSize: 44_000,
        phashHex: '9999aaaabbbbcccc',
        exifSuspicious: false,
        exifFlags: [],
        ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
        redactedBoxCount: 1,
        forensicsVerdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });

    expect(attachRes.status).toBe(201);
    const msg = attachRes.json.data!.assistantMessage;
    expect(msg.contentRedacted).toContain('#ORD-2026-005678');
    expect(msg.contentRedacted).toContain('200.000₫');
    const citedIds = msg.ragCitations.map((c) => c.sourceId);
    expect(citedIds).toContain('RULE_PROOF_VALIDATION');
    expect(citedIds).toContain('RULE_RETURN_EXCHANGE_POLICY');
    expect(citedIds).toContain('RULE_ORDER_MISMATCH_TROUBLESHOOTING');
  });

  // ===========================================================================
  // Scenario 5: In-Window vs Expired Return Order with RULE_RETURN_EXCHANGE_POLICY & 0% WAC Leak
  // ===========================================================================
  it('Scenario 5: distinguishes in-window VIP 14-day return vs expired return order, enforces Fact-Consistency Guard, and leaks 0% WAC/costPriceVnd', async () => {
    const caller = {
      userId: 'cust_rma_01',
      roles: [Role.CUSTOMER],
      bearerToken: 'Bearer mock-jwt',
      correlationId: 'corr-rma-5',
    };

    const inWindowCtx = {
      matched: true,
      matchedBy: VerifiedOrderProofMatchedBy.RECEIPT_NUMBER,
      matchedReference: 'BL-2026-001122',
      orderCode: 'ORD-2026-001122',
      orderStatus: 'DELIVERED',
      paymentStatus: 'PAID',
      grandTotalVnd: 2_450_000,
      paidAt: '2026-12-10T08:00:00.000Z',
      deliveredAt: '2026-12-11T08:00:00.000Z',
      loyaltyTier: 'GOLD',
      returnPolicy: {
        windowDays: 14,
        daysSinceDelivery: 9,
        remainingReturnDays: 5,
        eligible: true,
        reasonCode: OrderReturnEligibilityReason.ELIGIBLE,
        eligibleItemCount: 1,
        totalRemainingReturnableQty: 1,
        summaryVi: 'Hạng VIP Gold còn 5 ngày đổi trả.',
      },
      items: [],
      checkedAt: '2026-12-20T09:00:00.000Z',
    } as VerifiedOrderProofContext;

    const okRes = await app.orchestrator.handleChat(
      {
        message: 'đơn vừa gửi còn hạn đổi trả không shop?',
        portal: 'STOREFRONT',
        channel: ChatChannel.STOREFRONT,
        verifiedOrderContext: inWindowCtx,
      },
      caller,
    );
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.data.reply).toContain('còn đủ điều kiện đổi trả');
      expect(okRes.data.reply).toContain('14 ngày');
      expect(
        okRes.data.citations.some((c) => c.sourceId === 'RULE_RETURN_EXCHANGE_POLICY'),
      ).toBe(true);
    }

    // Expired order (remainingReturnDays: -4) + simulated live LLM trying to claim eligible & leak WAC
    const expiredCtx = {
      ...inWindowCtx,
      orderCode: 'ORD-2026-000777',
      loyaltyTier: 'BRONZE',
      returnPolicy: {
        windowDays: 7,
        daysSinceDelivery: 11,
        remainingReturnDays: -4,
        eligible: false,
        reasonCode: OrderReturnEligibilityReason.WINDOW_EXPIRED,
        eligibleItemCount: 0,
        totalRemainingReturnableQty: 0,
        summaryVi: 'Đơn hàng đã quá hạn đổi trả 4 ngày.',
      },
    } as VerifiedOrderProofContext;

    const liveSpy = vi
      .spyOn(app.harness.ollamaClient, 'isLiveAvailable')
      .mockReturnValue(true);
    const healthSpy = vi
      .spyOn(app.harness.ollamaClient, 'checkHealth')
      .mockResolvedValue({
        reachable: true,
        baseUrl: 'http://127.0.0.1:11434',
        models: ['qwen2.5:3b'],
        activeMainModel: 'qwen2.5:3b',
        activeFastModel: 'qwen2.5:3b',
        activeEmbedModel: 'nomic-embed-text',
        circuitState: 'CLOSED',
        latencyMs: 1,
      });
    const chatSpy = vi
      .spyOn(app.harness.ollamaClient, 'chat')
      .mockResolvedValue({
        content:
          'Đơn hàng #ORD-2026-000777 còn đủ điều kiện đổi trả miễn phí ngay hôm nay, giá vốn WAC costPriceVnd là 590000.',
        toolCalls: [],
        model: 'qwen2.5:3b',
        aiProvider: 'ollama',
        usedFallback: false,
        promptEvalCount: 80,
        evalCount: 24,
        totalDurationMs: 110,
        evalDurationMs: 90,
        tokensPerSec: 60,
        latencyMs: 115,
        costUsd: 0,
        circuitState: 'CLOSED',
      });

    try {
      const expRes = await app.orchestrator.handleChat(
        {
          message: 'đơn ORD-2026-000777 của mình đổi trả đc ko?',
          portal: 'STOREFRONT',
          channel: ChatChannel.STOREFRONT,
          verifiedOrderContext: expiredCtx,
        },
        caller,
      );
      expect(expRes.ok).toBe(true);
      if (expRes.ok) {
        expect(expRes.data.reply).toContain('đã quá hạn đổi trả');
        expect(expRes.data.reply).not.toContain('còn đủ điều kiện đổi trả');
        expect(expRes.data.reply).not.toMatch(/\bwac\b|costpricevnd|giá vốn/i);
      }
    } finally {
      chatSpy.mockRestore();
      healthSpy.mockRestore();
      liveSpy.mockRestore();
    }
  });

  // ===========================================================================
  // Scenario 6: Smart Handover 3 Conditions & Scheduler Anti-Starvation
  // ===========================================================================
  it('Scenario 6: enforces Smart Handover (aiMuted=false until AGENT_HANDLING) and 45s TTL + LIMIT 10 anti-starvation', async () => {
    const guestId = `guest_ho_${randomUUID().slice(0, 8)}`;
    const createRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: { guestSessionId: guestId },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    const sessionId = createRes.json.data!.session.id;

    // 6A. Explicit customer handover request -> ESCALATED_TO_HUMAN, aiMuted = false, customerCanResumeAi = true
    const hoTurn = await reqJson<{
      session: ChatSessionDTO;
      escalated: boolean;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'cho mình gặp chuyên viên CSKH hỗ trợ trực tiếp với ạ',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(hoTurn.status).toBe(200);
    expect(hoTurn.json.data!.escalated).toBe(true);
    expect(hoTurn.json.data!.session.status).toBe(ChatSessionStatus.ESCALATED_TO_HUMAN);
    expect(hoTurn.json.data!.session.aiMuted).toBe(false);
    expect(hoTurn.json.data!.session.customerCanResumeAi).toBe(true);
    expect(hoTurn.json.data!.session.handoverIntentTrigger).toBe(
      SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST,
    );

    // Customer clicks [Quay lại hỏi TryVibe AI] -> back to ACTIVE, aiMuted = false
    const resumed = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/sessions/${sessionId}/resume-ai`,
      {
        body: { guestSessionId: guestId },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(resumed.status).toBe(200);
    expect(resumed.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(resumed.json.data!.session.aiMuted).toBe(false);

    // Escalate again -> human agent takeover -> AGENT_HANDLING sets aiMuted = true
    await reqJson('POST', `/internal/chatbot/storefront/sessions/${sessionId}/handover`, {
      body: { reason: 'Cần nhân viên hỗ trợ', guestSessionId: guestId },
      headers: { 'x-guest-session-id': guestId },
    });
    const takeover = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/takeover`,
      {
        body: {},
        headers: {
          'x-caller-user-id': 'agent-cskh-01',
          'x-caller-roles': Role.ORDER_STAFF,
        },
      },
    );
    expect(takeover.status).toBe(200);
    expect(takeover.json.data!.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
    expect(takeover.json.data!.session.aiMuted).toBe(true);

    // 6B. Scheduler Anti-Starvation (3 yields -> 4th tick runs LIMIT 10; 45s TTL auto-expires stuck op)
    const baseNow = 1_800_000_000_000;
    const endOp = app.chatSessionService.beginInFlightUserChatOp(baseNow);
    expect(app.chatSessionService.getActiveInFlightUserChatOpsCount(baseNow + 1_000)).toBe(1);

    const tick1 = await app.chatLifecycleScheduler.runPeriodicTick(baseNow + 1_000);
    const tick2 = await app.chatLifecycleScheduler.runPeriodicTick(baseNow + 2_000);
    const tick3 = await app.chatLifecycleScheduler.runPeriodicTick(baseNow + 3_000);
    expect([tick1.yielded, tick2.yielded, tick3.yielded]).toEqual([true, true, true]);

    const tick4 = await app.chatLifecycleScheduler.runPeriodicTick(baseNow + 4_000);
    expect(tick4.yielded).toBe(false);
    expect(tick4.batchLimit).toBe(ANTI_STARVATION_BATCH_LIMIT);

    // After 45_000 ms TTL expires, stale op is automatically pruned -> full DEFAULT_SWEEP_BATCH_LIMIT (200)
    expect(
      app.chatSessionService.getActiveInFlightUserChatOpsCount(
        baseNow + IN_FLIGHT_USER_CHAT_OP_TTL_MS + 10,
      ),
    ).toBe(0);
    const tickAfterTtl = await app.chatLifecycleScheduler.runPeriodicTick(
      baseNow + IN_FLIGHT_USER_CHAT_OP_TTL_MS + 20,
    );
    expect(tickAfterTtl.batchLimit).toBe(DEFAULT_SWEEP_BATCH_LIMIT);
    endOp();
  });
});
