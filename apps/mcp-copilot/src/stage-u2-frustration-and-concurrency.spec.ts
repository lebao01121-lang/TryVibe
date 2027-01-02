import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChatAttachmentType,
  ChatIntegrityChainReason,
  DamageProofElaAdvisoryFlag,
  DamageProofResolutionOptionType,
  DamageProofSkuMatchVerdict,
  FrustrationLevel,
  OmnichannelPlatform,
  ReceiptOcrMode,
  Role,
  type ChatMessageDTO,
  type ChatReceiptAttachment,
  type ChatSessionDTO,
  type ChatSessionDetailDTO,
  type ChatSessionIntegrityAuditDto,
  type WhisperAiAssistResponse,
} from '@atelier/contracts';
import { loadConfig } from './config.js';
import type { OmnichannelLlmLoadStatus } from './orchestrator.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

function makeUnsignedTestJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString(
    'base64url',
  );
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `Bearer ${header}.${body}.sig-stage-u2-copilot-test`;
}

function collectAllKeysAndStrings(
  value: unknown,
  keysOut: string[] = [],
  stringsOut: string[] = [],
): { keys: string[]; strings: string[] } {
  if (typeof value === 'string') {
    stringsOut.push(value);
    return { keys: keysOut, strings: stringsOut };
  }
  if (!value || typeof value !== 'object') {
    return { keys: keysOut, strings: stringsOut };
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectAllKeysAndStrings(item, keysOut, stringsOut);
    }
    return { keys: keysOut, strings: stringsOut };
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    keysOut.push(k);
    collectAllKeysAndStrings(v, keysOut, stringsOut);
  }
  return { keys: keysOut, strings: stringsOut };
}

describe('STAGE-U2 + STAGE-U3 Copilot — Per-Session Hash-Chain Mutex (CHK-07), Frustration Escalation & Priority Boost (CHK-11), @TryVibe AI Whisper De-escalation & Damage-Proof HITL (CHK-11/14), and LLM Load Status (CHK-10)', () => {
  const testDataDir = resolve(
    process.cwd(),
    '../../.project-data/tmp/vitest-pgdata',
    `stage-u2-copilot-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'stage-u2-copilot-internal-secret-2026!';
  const piiSecret = 'stage-u2-copilot-pii-kek-secret-2026-32b!';

  let mockBffServer: Server;
  let mockBffUrl: string;
  let app: McpCopilotApp;
  let baseUrl: string;

  const staffBearer = makeUnsignedTestJwt({
    sub: 'staff_u2_01',
    roles: [Role.ORDER_STAFF],
  });
  const superAdminBearer = makeUnsignedTestJwt({
    sub: 'super_u2_01',
    roles: [Role.SUPER_ADMIN],
  });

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

    const deliveredTwoDaysAgo = new Date(
      Date.now() - 2 * 86_400_000,
    ).toISOString();

    mockBffServer = createServer((req, res) => {
      const urlStr = req.url ?? '/';
      const parsedUrl = new URL(urlStr, 'http://127.0.0.1');

      const sendOk = (data: unknown) => {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ success: true, data }));
      };

      const orderMatch = /^\/api\/v1\/admin\/orders\/([^/]+)$/.exec(
        parsedUrl.pathname,
      );
      if (orderMatch) {
        const ref = decodeURIComponent(orderMatch[1]!).toUpperCase();
        if (ref === 'ORD-2026-U201' || ref === 'SHP-261222U299' || ref === '261222U299') {
          sendOk({
            orderCode: ref === '261222U299' ? 'SHP-261222U299' : ref,
            orderChannel: ref.includes('SHP') || ref === '261222U299' ? 'SHOPEE_SHOP' : 'WEB_STOREFRONT',
            externalOrderSn: ref.includes('SHP') || ref === '261222U299' ? '261222U299' : undefined,
            status: 'DELIVERED',
            paymentStatus: 'PAID',
            paymentMethod: 'SEPAY_QR',
            grandTotalVnd: 1_290_000,
            deliveredAt: deliveredTwoDaysAgo,
            loyaltyTier: 'VIP',
            customerName: 'Khách VIP Minh Châu',
            customerPhone: '0909112233',
            shippingAddress: '88 Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
            // Sneaky internal fields from upstream mock to prove Whisper strips 100% of WAC/COGS!
            weightedAvgCostVnd: 420_000,
            cogsVnd: 420_000,
            items: [
              {
                orderItemId: 'oi_u2_1',
                productId: 'prod_satin_u2',
                productName: 'Đầm Lụa Satin Ánh Ngọc',
                skuCode: 'TV-SATIN-PEARL-M',
                colorName: 'Kem Ngọc',
                sizeCode: 'M',
                qty: 1,
                unitPriceVnd: 1_290_000,
                costPriceVnd: 420_000,
                isFlashSale: false,
              },
            ],
          });
          return;
        }
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            success: false,
            error: { code: 'NOT_FOUND', message: 'Order not found' },
          }),
        );
        return;
      }

      if (/^\/api\/v1\/admin\/orders\/[^/]+\/receipts$/.test(parsedUrl.pathname)) {
        sendOk([]);
        return;
      }
      if (parsedUrl.pathname === '/api/v1/admin/rma') {
        sendOk([]);
        return;
      }
      if (parsedUrl.pathname.startsWith('/api/v1/admin/inventory/')) {
        sendOk([
          {
            skuCode: 'TV-SATIN-PEARL-M',
            productId: 'prod_satin_u2',
            productName: 'Đầm Lụa Satin Ánh Ngọc',
            colorName: 'Kem Ngọc',
            sizeCode: 'M',
            availableQty: 8,
            warehouseName: 'Kho Trung Tâm Q1',
          },
          {
            skuCode: 'TV-SATIN-PEARL-L',
            productId: 'prod_satin_u2',
            productName: 'Đầm Lụa Satin Ánh Ngọc',
            colorName: 'Kem Ngọc',
            sizeCode: 'L',
            availableQty: 5,
            warehouseName: 'Kho Trung Tâm Q1',
          },
        ]);
        return;
      }
      if (parsedUrl.pathname.startsWith('/api/v1/admin/products/')) {
        sendOk({
          id: 'prod_satin_u2',
          name: 'Đầm Lụa Satin Ánh Ngọc',
          variants: [
            { skuCode: 'TV-SATIN-PEARL-M', colorName: 'Kem Ngọc', sizeCode: 'M' },
            { skuCode: 'TV-SATIN-PEARL-L', colorName: 'Kem Ngọc', sizeCode: 'L' },
          ],
        });
        return;
      }

      sendOk([]);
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
        ragDbName: 'rag_vector_db_stage_u2_copilot',
        ollamaOfflineMode: true,
        allowUnsignedTestJwt: true,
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
    await app.close().catch(() => undefined);
    rmSync(testDataDir, { recursive: true, force: true });
  });

  // ===========================================================================
  // 1. CHK-07 / BN-02: 5-Way Concurrent Promise.all Turn Burst on Same Session
  //    -> Contiguous seq_no, 0 Collisions, Re-entrant Safe, Valid SHA-256 Chain
  // ===========================================================================
  it('CHK-07: serializes a 5-way concurrent Promise.all turn burst on the exact same sessionId with 0 seq_no errors, FIFO ordering, re-entrant lock safety, and HMAC-SHA256 integrity audit isValid === true', async () => {
    // Verify re-entrancy of withSessionWriteLock (nested lock on same sessionId never deadlocks)
    const executionLog: string[] = [];
    const nestedResult = await app.chatSessionService.withSessionWriteLock(
      'sess_reentrant_check',
      async () => {
        executionLog.push('outer:start');
        const inner = await app.chatSessionService.withSessionWriteLock(
          'sess_reentrant_check',
          async () => {
            executionLog.push('inner:run');
            return 42;
          },
        );
        executionLog.push('outer:end');
        return inner;
      },
    );
    expect(nestedResult).toBe(42);
    expect(executionLog).toEqual(['outer:start', 'inner:run', 'outer:end']);

    // Create a single omnichannel TikTok Shop customer session
    const guestId = `guest_burst_${randomUUID().slice(0, 8)}`;
    const createRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.TIKTOK_SHOP,
          externalThreadId: `tts_burst_${randomUUID().slice(0, 8)}`,
          guestSessionId: guestId,
          title: 'Khách TikTok nhắn dồn 5 tin liên tiếp',
        },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(createRes.status).toBe(201);
    const sessionId = createRes.json.data!.session.id;

    const burstPrompts = [
      'Chào shop ơi cho mình hỏi chính sách giao hàng của TryVibe nhé',
      'Phí ship nội thành TP.HCM hiện tính như thế nào vậy shop?',
      'Shop có hỗ trợ đổi size trong vòng 7 ngày kể từ khi nhận hàng không ạ?',
      'Đầm lụa satin bên mình nên giặt tay hay giặt máy để bền vải nhất?',
      'Cảm ơn shop nhiều nha!',
    ];

    // Fire all 5 HTTP turn requests concurrently on the EXACT same sessionId!
    const burstResponses = await Promise.all(
      burstPrompts.map((message) =>
        reqJson<{
          session: ChatSessionDTO;
          userMessage: ChatMessageDTO;
          assistantMessage: ChatMessageDTO | null;
        }>(
          'POST',
          `/internal/chatbot/storefront/sessions/${encodeURIComponent(sessionId)}/messages`,
          {
            body: { message, guestSessionId: guestId },
            headers: { 'x-guest-session-id': guestId },
          },
        ),
      ),
    );

    for (const r of burstResponses) {
      expect(r.status).toBe(200);
      expect(r.json.success).toBe(true);
      expect(r.json.data?.userMessage.id).toBeTruthy();
    }

    // Inspect all persisted messages in rag_vector_db -> strictly contiguous 1..N seq_no with 0 gaps/forks
    const detail = await app.chatSessionService.getSessionDetail(sessionId, {
      isSuperAdmin: true,
      includeInternalWhispers: true,
    });
    expect(detail.messages.length).toBeGreaterThanOrEqual(10);
    const seqNos = detail.messages.map((m) => m.seqNo);
    const expectedContiguous = Array.from(
      { length: detail.messages.length },
      (_, idx) => idx + 1,
    );
    expect(seqNos).toEqual(expectedContiguous);

    // Run cryptographic HMAC-SHA256 integrity chain audit (both direct service & HTTP route)
    const directAudit = await app.chatSessionService.verifySessionIntegrity(sessionId);
    expect(directAudit.valid).toBe(true);
    expect(directAudit.isValid).toBe(true);
    expect(directAudit.reason).toBe(ChatIntegrityChainReason.VALID);
    expect(directAudit.verifiedMessages).toBe(detail.messages.length);
    expect(directAudit.brokenAtSeqNo).toBeNull();

    const httpAudit = await reqJson<ChatSessionIntegrityAuditDto>(
      'GET',
      `/internal/chatbot/admin/sessions/${encodeURIComponent(sessionId)}/integrity-audit`,
      { headers: { Authorization: superAdminBearer } },
    );
    expect(httpAudit.status).toBe(200);
    expect(httpAudit.json.data!.valid).toBe(true);
  });

  // ===========================================================================
  // 2. CHK-11 / UPG-04: Multi-Turn Frustration Escalation
  //    (CALM -> RISING -> HIGH_ESCALATION_RISK) -> priorityTier === 'CRITICAL' & >= 92
  // ===========================================================================
  it('CHK-11: tracks multi-turn Vietnamese frustration trajectory (CALM -> RISING -> HIGH_ESCALATION_RISK), persists frustrationTrajectory on messages, and elevates priorityTier === CRITICAL & priorityScore >= 92', async () => {
    const guestId = `guest_frust_${randomUUID().slice(0, 8)}`;
    const createRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
          externalThreadId: `shp_frust_${randomUUID().slice(0, 8)}`,
          externalOrderSn: '261222U299',
          attributedOrderCode: 'SHP-261222U299',
          guestSessionId: guestId,
          title: 'Khách Shopee hỏi về đơn hàng SHP-261222U299',
        },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(createRes.status).toBe(201);
    const sessionId = createRes.json.data!.session.id;

    // Turn 1: Polite policy inquiry -> CALM (polite hypothetical dampener prevents false alarm!)
    const turn1 = await reqJson<{
      session: ChatSessionDTO;
      userMessage: ChatMessageDTO;
    }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        body: {
          message: 'Shop cho mình hỏi quy trình hoàn tiền đơn hàng như thế nào ạ?',
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(turn1.status).toBe(200);
    expect(turn1.json.data!.session.frustrationLevel).toBe(FrustrationLevel.CALM);
    expect(turn1.json.data!.session.frustrationScore ?? 0).toBeLessThan(35);
    expect(turn1.json.data!.session.priorityTier).not.toBe('CRITICAL');

    // Turn 2: Delivery delay + emotional frustration -> RISING (35..64)
    const turn2 = await reqJson<{
      session: ChatSessionDTO;
      userMessage: ChatMessageDTO;
    }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        body: {
          message:
            'Đơn giao chậm quá rồi shop ơi, 5 ngày rồi mà vẫn chưa giao, bực mình thật sự!',
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(turn2.status).toBe(200);
    expect(turn2.json.data!.session.frustrationLevel).toBe(FrustrationLevel.RISING);
    expect(turn2.json.data!.session.frustrationScore ?? 0).toBeGreaterThanOrEqual(35);
    expect(turn2.json.data!.session.frustrationScore ?? 0).toBeLessThan(65);

    // Turn 3: Severe escalation threat (fraud accusation + platform report + 1-star threat) -> HIGH_ESCALATION_RISK (>= 65)
    const turn3 = await reqJson<{
      session: ChatSessionDTO;
      userMessage: ChatMessageDTO;
    }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        body: {
          message:
            'LÀM ĂN KIỂU GÌ VẬY?? Shop lừa đảo khách à?! Hoàn tiền ngay không tôi báo cáo sàn Shopee và đánh giá 1 sao ngay lập tức!!!',
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(turn3.status).toBe(200);
    const escalatedSess = turn3.json.data!.session;
    expect(escalatedSess.frustrationLevel).toBe(
      FrustrationLevel.HIGH_ESCALATION_RISK,
    );
    expect(escalatedSess.frustrationScore ?? 0).toBeGreaterThanOrEqual(65);
    expect(String(escalatedSess.priorityTier)).toBe('CRITICAL');
    expect(escalatedSess.priorityScore ?? 0).toBeGreaterThanOrEqual(92);

    // Confirm getSessionDetail exposes full 3-point FrustrationTrajectory & admin filter finds CRITICAL session
    const detail = await app.chatSessionService.getSessionDetail(sessionId, {
      isSuperAdmin: true,
      includeInternalWhispers: true,
    });
    expect(detail.frustrationLevel).toBe(FrustrationLevel.HIGH_ESCALATION_RISK);
    expect(detail.frustrationScore).toBeGreaterThanOrEqual(65);
    expect(detail.frustrationTrajectory).toBeDefined();
    expect(detail.frustrationTrajectory!.shouldBoostQueuePriority).toBe(true);
    expect(detail.frustrationTrajectory!.turnHistory?.map((p) => p.level)).toEqual([
      FrustrationLevel.CALM,
      FrustrationLevel.RISING,
      FrustrationLevel.HIGH_ESCALATION_RISK,
    ]);

    const criticalListRes = await reqJson<{
      sessions: ChatSessionDTO[];
      total: number;
    }>(
      'GET',
      '/internal/chatbot/admin/sessions?priorityTier=CRITICAL&pageSize=20',
      { headers: { Authorization: staffBearer } },
    );
    expect(criticalListRes.status).toBe(200);
    expect(
      criticalListRes.json.data!.sessions.some((s) => s.id === sessionId),
    ).toBe(true);
  });

  // ===========================================================================
  // 3. CHK-11 & CHK-14: @TryVibe AI Whisper Empathetic De-escalation +
  //    Margin-Guarded (>= 15%) Goodwill Voucher + DAMAGE_PROOF 2-Option HITL
  //    Advice with ZERO WAC/COGS Leakage
  // ===========================================================================
  it('CHK-11 & CHK-14: surfaces empathetic de-escalation, Margin Guard >= 15% TV-CARE goodwill voucher, and damageProofForensics (SKU color verdict + ELA advisory + 2 HITL options) in @TryVibe AI Whisper with 0 leaked WAC/COGS fields', async () => {
    const guestId = `guest_whisper_u2_${randomUUID().slice(0, 8)}`;
    const createRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
          externalThreadId: `shp_whisper_${randomUUID().slice(0, 8)}`,
          externalOrderSn: '261222U299',
          attributedOrderCode: 'SHP-261222U299',
          guestSessionId: guestId,
          title: 'Khiếu nại rách đường may đơn SHP-261222U299',
        },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(createRes.status).toBe(201);
    const sessionId = createRes.json.data!.session.id;

    // Customer sends angry complaint message -> elevates session to HIGH_ESCALATION_RISK & CRITICAL >= 92
    const angryMsgRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/storefront/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        body: {
          message:
            'Bực mình quá shop ơi! Nhận đầm bị rách toạc đường may, làm ăn vô trách nhiệm vậy không xử lý ngay mình báo cáo sàn và cho 1 sao luôn!!',
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(angryMsgRes.status).toBe(200);
    expect(angryMsgRes.json.data!.session.frustrationLevel).toBe(
      FrustrationLevel.HIGH_ESCALATION_RISK,
    );
    expect(String(angryMsgRes.json.data!.session.priorityTier)).toBe('CRITICAL');

    // Attach DAMAGE_PROOF with damageProofForensics report (including sneaky cost keys to prove Layer-5 stripping!)
    const attachRes = await reqJson<{ attachment: ChatReceiptAttachment }>(
      'POST',
      `/internal/chatbot/sessions/${encodeURIComponent(sessionId)}/attachments`,
      {
        body: {
          attachmentType: ChatAttachmentType.DAMAGE_PROOF,
          orderCode: 'SHP-261222U299',
          caption: 'Ảnh vết rách ở sườn váy đơn SHP-261222U299',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `proofs/dmg_u2_${randomUUID().slice(0, 8)}.jpg`,
          mimeType: 'image/jpeg',
          byteSize: 64_500,
          phashHex: 'b2c3d4e5f6071829',
          ocrMode: ReceiptOcrMode.SKIPPED,
          guestSessionId: guestId,
          damageProofForensics: {
            whiteBalanceNormalized: true,
            matchedSkuCode: 'TV-SATIN-PEARL-M',
            cielabChromaDeltaE: 4.2,
            skuMatchVerdict: 'MATCHED_ORDERED_SKU',
            localizedElaRatio: 2.85,
            elaAdvisoryFlag: 'LOCALIZED_PASTE_REVIEW_HITL',
            // Sneaky internal cost fields that MUST be stripped by Layer-5 redaction
            movingWacVnd: 420_000,
            cogsVnd: 420_000,
            costPriceVnd: 420_000,
            recommendedResolutionOptions: [
              {
                optionCode: DamageProofResolutionOptionType.KEEP_ITEM_VOUCHER,
                labelVi: 'Tặng Voucher giữ hàng 100.000₫ (khách tự khâu nhẹ đường chỉ)',
                rationaleVi:
                  'Tiết kiệm chi phí vận chuyển thu hồi 2 chiều và giữ biên lợi nhuận gộp >= 15%.',
                voucherAmountVnd: 100_000,
                estimatedTwoWayShippingVnd: 65_000,
                quarantineDisposition: false,
                isMarginOptimal: true,
                hitlApprovalRequired: true,
              },
              {
                optionCode:
                  DamageProofResolutionOptionType.EXCHANGE_1_TO_1_QUARANTINE,
                labelVi: 'Thu hồi đổi mới 1-1 tận nơi & nhập kho lỗi QUARANTINE',
                rationaleVi:
                  'Đổi mới sản phẩm nguyên vẹn cho khách VIP, hàng lỗi đưa vào kho cách ly QUARANTINE chờ QC.',
                voucherAmountVnd: null,
                estimatedTwoWayShippingVnd: 65_000,
                quarantineDisposition: true,
                isMarginOptimal: false,
                hitlApprovalRequired: true,
              },
            ],
            hitlOnlyNoAutoReject: true,
            summaryVi:
              'Màu sắc khớp SKU TV-SATIN-PEARL-M sau cân bằng trắng; phát hiện ELA cục bộ 2.85 cần chuyên viên xem xét HITL.',
          },
        },
      },
    );
    expect(attachRes.status).toBe(201);
    const persistedAtt = attachRes.json.data!.attachment;
    expect(persistedAtt.damageProofForensics).toBeDefined();
    expect(persistedAtt.damageProofForensics!.skuMatchVerdict).toBe(
      DamageProofSkuMatchVerdict.MATCHED_PURCHASED_SKU,
    );
    expect(persistedAtt.damageProofForensics!.elaAdvisoryFlag).toBe(
      DamageProofElaAdvisoryFlag.LOCALIZED_SEAM_ANOMALY_HITL_REVIEW,
    );
    expect(
      persistedAtt.damageProofForensics!.recommendedResolutionOptions,
    ).toHaveLength(2);

    // Confirm attachment enrichment kept the session's HMAC-SHA256 integrity chain 100% valid!
    const postAttachAudit =
      await app.chatSessionService.verifySessionIntegrity(sessionId);
    expect(postAttachAudit.valid).toBe(true);
    expect(postAttachAudit.isValid).toBe(true);

    // Staff invokes @TryVibe AI Whisper
    const whisperRes = await reqJson<WhisperAiAssistResponse>(
      'POST',
      `/internal/chatbot/admin/sessions/${encodeURIComponent(sessionId)}/whisper-ai`,
      {
        headers: { Authorization: staffBearer },
        body: {
          promptText: '@TryVibe AI tư vấn hướng xử lý khiếu nại đơn này cho khách',
          actorId: 'staff_u2_01',
          actorRole: Role.ORDER_STAFF,
        },
      },
    );
    expect(whisperRes.status).toBe(200);
    const meta = whisperRes.json.data!.metadata;

    // Part A (Internal Whisper Card for Staff):
    // 1) Surfaces frustration heat level + Margin Guard >= 15% TV-CARE goodwill voucher
    expect(meta.internalAnalysisVi).toContain('🔥 Nhiệt độ cảm xúc: HIGH_ESCALATION_RISK');
    expect(meta.internalAnalysisVi).toContain('Margin Guard >= 15%');
    expect(meta.internalAnalysisVi).toContain('TV-CARE');
    // 2) Surfaces DAMAGE_PROOF Forensics SKU verdict + ELA advisory + 2 HITL resolution options
    expect(meta.internalAnalysisVi).toContain('MATCHED_PURCHASED_SKU');
    expect(meta.internalAnalysisVi).toContain('MATCHED_ORDERED_SKU');
    expect(meta.internalAnalysisVi).toContain('LOCALIZED_SEAM_ANOMALY_HITL_REVIEW');
    expect(meta.internalAnalysisVi).toContain('LOCALIZED_PASTE_REVIEW_HITL');
    expect(meta.internalAnalysisVi).toContain('Voucher giữ hàng');
    expect(meta.internalAnalysisVi).toContain('QUARANTINE');

    // Part B (Customer-Facing Suggested Reply Draft):
    // Empathetic apology + goodwill voucher + 2-option choice, with ZERO internal tokens (no QUARANTINE, ELA, WAC, COGS)
    expect(meta.suggestedCustomerReplyVi).toMatch(/xin lỗi/i);
    expect(meta.suggestedCustomerReplyVi).toContain('TV-CARE');
    expect(meta.suggestedCustomerReplyVi).toMatch(/đổi mới 1-1/i);
    expect(meta.suggestedCustomerReplyVi).not.toMatch(
      /\b(?:QUARANTINE|LOCALIZED_SEAM_ANOMALY_HITL_REVIEW|LOCALIZED_PASTE_REVIEW_HITL|WAC|COGS|Qwen|Ollama)\b/i,
    );

    // Hard Layer-5 Zero-Cost-Leak Audit across EVERY key and string in the Whisper response & session detail
    const detailAfterWhisper = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/admin/sessions/${encodeURIComponent(sessionId)}`,
      { headers: { Authorization: staffBearer } },
    );
    expect(detailAfterWhisper.status).toBe(200);

    for (const payloadToScan of [whisperRes.json, detailAfterWhisper.json]) {
      const { keys, strings } = collectAllKeysAndStrings(payloadToScan);
      for (const key of keys) {
        expect(key).not.toMatch(
          /^(?:wac|wacVnd|movingWacVnd|weightedAvgCostVnd|cogs|cogsVnd|costPrice|costPriceVnd|unitCostVnd|grossMarginPct)$/i,
        );
      }
      for (const str of strings) {
        expect(str).not.toMatch(
          /\b(?:weightedAvgCostVnd|movingWacVnd|costPriceVnd|cogsVnd|420[.,_]?000)\b/i,
        );
      }
    }
  });

  // ===========================================================================
  // 4. CHK-10 / BN-03: Live LLM Stream Depth Telemetry & localZeroCostMode
  // ===========================================================================
  it('CHK-10: exposes GET /internal/chatbot/omnichannel/load-status (and /ready telemetry) with localZeroCostMode === true and tracks activeOllamaStreams & backpressureRecommended >= 6 accurately', async () => {
    // 1) Baseline idle check
    const idleRes = await reqJson<OmnichannelLlmLoadStatus>(
      'GET',
      '/internal/chatbot/omnichannel/load-status',
    );
    expect(idleRes.status).toBe(200);
    expect(idleRes.json.data).toEqual({
      activeOllamaStreams: 0,
      maxRecommendedConcurrentStreams: 6,
      backpressureRecommended: false,
      localZeroCostMode: true,
    });

    // 2) Simulate 6 concurrent in-flight Ollama generation streams (including 1 that throws) to prove try/finally safety
    let releaseStreams!: () => void;
    const holdGate = new Promise<void>((resolveHold) => {
      releaseStreams = resolveHold;
    });

    const inFlightTasks = Array.from({ length: 6 }, (_, idx) =>
      app.orchestrator
        .withTrackedOllamaStream(async () => {
          await holdGate;
          if (idx === 5) {
            throw new Error('simulated_stream_abort');
          }
          return idx;
        })
        .catch(() => 'recovered'),
    );

    // Yield one microtask so all 6 streams enter withTrackedOllamaStream
    await Promise.resolve();

    const busyRes = await reqJson<OmnichannelLlmLoadStatus>(
      'GET',
      '/internal/chatbot/omnichannel/load-status',
    );
    expect(busyRes.status).toBe(200);
    expect(busyRes.json.data).toEqual({
      activeOllamaStreams: 6,
      maxRecommendedConcurrentStreams: 6,
      backpressureRecommended: true,
      localZeroCostMode: true,
    });

    // Confirm GET /ready also surfaces activeOllamaStreams & transactionalDbConnections === 0
    const readyRes = await fetch(`${baseUrl}/ready`);
    const readyJson = (await readyRes.json()) as {
      activeOllamaStreams?: number;
      maxRecommendedConcurrentStreams?: number;
      backpressureRecommended?: boolean;
      localZeroCostMode?: boolean;
      transactionalDbConnections?: number;
    };
    expect(readyJson.activeOllamaStreams).toBe(6);
    expect(readyJson.maxRecommendedConcurrentStreams).toBe(6);
    expect(readyJson.backpressureRecommended).toBe(true);
    expect(readyJson.localZeroCostMode).toBe(true);
    expect(readyJson.transactionalDbConnections).toBe(0);

    // Release all 6 streams -> activeOllamaStreams MUST return cleanly to 0
    releaseStreams();
    await Promise.all(inFlightTasks);

    const postReleaseRes = await reqJson<OmnichannelLlmLoadStatus>(
      'GET',
      '/internal/chatbot/omnichannel/load-status',
    );
    expect(postReleaseRes.status).toBe(200);
    expect(postReleaseRes.json.data).toEqual({
      activeOllamaStreams: 0,
      maxRecommendedConcurrentStreams: 6,
      backpressureRecommended: false,
      localZeroCostMode: true,
    });
  });
});
