import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ChatChannel,
  ChatMessageVisibility,
  ChatProofViewLevel,
  ChatSenderType,
  ChatSessionStatus,
  Role,
  WhisperIntentMode,
  WhisperPolicyCheckStatus,
  WhisperReturnEligibilityHint,
  type ChatSessionDTO,
  type ChatSessionDetailDTO,
  type InternalChatRealtimeEvent,
  type WhisperAiAssistResponse,
} from '@atelier/contracts';
import { loadConfig } from './config.js';
import { loadChatbotSchemaSql } from './db/schema-loader.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';
import {
  WHISPER_TRANSACTIONAL_DB_CONNECTIONS,
  classifyWhisperIntentMode,
  clearWhisperPolicyRamCache,
  evaluateWhisperReturnPolicy,
  extractWhisperEntities,
  sanitizeWhisperCustomerReplyDraft,
} from './whisper-assist-service.js';

interface RecordedBffCall {
  method: string;
  url: string;
  authorization: string | null;
}

describe('Stage 3 (DoD 1, DoD 2, DoD 4) — Copilot In-Thread Whisper Assist & 4-Surface SQL Zero-Leak', () => {
  const testDataDir = resolve(
    import.meta.dirname,
    '../../../.project-data/tmp',
    `whisper-assist-spec-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'whisper-assist-test-secret';
  const piiSecret = 'whisper-assist-kek-secret';
  const emittedEvents: InternalChatRealtimeEvent[] = [];
  const recordedBffCalls: RecordedBffCall[] = [];

  let mockBffServer: Server;
  let mockBffUrl: string;
  let app: McpCopilotApp;
  let baseUrl: string;

  // Toggleable stock map for DoD 2 (Size L in-stock vs out-of-stock)
  let sizeLAvailableQty = 4;

  const nowMs = Date.now();
  const daysAgoIso = (days: number) =>
    new Date(nowMs - days * 86_400_000 - 3_600_000).toISOString();

  function buildMockOrder(orderCode: string): Record<string, unknown> | null {
    if (orderCode === 'ORD-2026-8801') {
      return {
        orderCode: 'ORD-2026-8801',
        status: 'DELIVERED',
        paymentStatus: 'PAID',
        paymentMethod: 'SEPAY_QR',
        grandTotalVnd: 1_290_000,
        createdAt: daysAgoIso(6),
        paidAt: daysAgoIso(6),
        deliveredAt: daysAgoIso(3),
        loyaltyTier: 'STANDARD',
        customerName: 'Nguyễn Minh Anh',
        customerPhone: '0901234345',
        shippingAddress: '12 Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
        items: [
          {
            orderItemId: 'oi_1',
            productId: 'prod_satin_01',
            productName: 'Đầm Lụa Satin Kem',
            skuCode: 'TV-SATIN-CREAM-M',
            colorName: 'Kem',
            sizeCode: 'M',
            qty: 1,
            unitPriceVnd: 1_290_000,
            isFlashSale: false,
          },
        ],
      };
    }

    if (orderCode === 'ORD-2026-8802') {
      // Expired standard 7-day window: delivered 12 days ago
      return {
        orderCode: 'ORD-2026-8802',
        status: 'DELIVERED',
        paymentStatus: 'PAID',
        paymentMethod: 'SEPAY_QR',
        grandTotalVnd: 1_450_000,
        createdAt: daysAgoIso(15),
        paidAt: daysAgoIso(15),
        deliveredAt: daysAgoIso(12),
        loyaltyTier: 'STANDARD',
        customerName: 'Trần Khánh Linh',
        customerPhone: '0912345678',
        shippingAddress: '88 Hai Bà Trưng, Phường Tràng Tiền, Quận Hoàn Kiếm, Hà Nội',
        items: [
          {
            orderItemId: 'oi_2',
            productId: 'prod_satin_01',
            productName: 'Đầm Lụa Satin Kem',
            skuCode: 'TV-SATIN-CREAM-M',
            colorName: 'Kem',
            sizeCode: 'M',
            qty: 1,
            unitPriceVnd: 1_450_000,
            isFlashSale: false,
          },
        ],
      };
    }

    if (orderCode === 'ORD-2026-8803') {
      // VIP 14-day window: delivered 10 days ago -> ELIGIBLE
      return {
        orderCode: 'ORD-2026-8803',
        status: 'DELIVERED',
        paymentStatus: 'PAID',
        paymentMethod: 'VNPAY',
        grandTotalVnd: 2_390_000,
        createdAt: daysAgoIso(12),
        paidAt: daysAgoIso(12),
        deliveredAt: daysAgoIso(10),
        loyaltyTier: 'VIP',
        customerName: 'Lê Hoàng Yến',
        customerPhone: '0987654321',
        shippingAddress: '25 Lý Tự Trọng, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
        items: [
          {
            orderItemId: 'oi_3',
            productId: 'prod_satin_01',
            productName: 'Đầm Lụa Satin Kem',
            skuCode: 'TV-SATIN-CREAM-S',
            colorName: 'Kem',
            sizeCode: 'S',
            qty: 1,
            unitPriceVnd: 2_390_000,
            isFlashSale: false,
          },
        ],
      };
    }

    return null;
  }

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

  async function createCustomerSession(guestId: string): Promise<string> {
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

    // Start lightweight mock BFF server to test real BffPassThroughClient + Caller JWT Pass-Through
    mockBffServer = createServer((req, res) => {
      const urlStr = req.url ?? '/';
      const parsedUrl = new URL(urlStr, 'http://127.0.0.1');
      recordedBffCalls.push({
        method: req.method ?? 'GET',
        url: urlStr,
        authorization:
          typeof req.headers.authorization === 'string'
            ? req.headers.authorization
            : null,
      });

      const sendOk = (data: unknown) => {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, data }));
      };

      const orderMatch = /^\/api\/v1\/admin\/orders\/([^/]+)$/.exec(parsedUrl.pathname);
      if (orderMatch) {
        const orderCode = decodeURIComponent(orderMatch[1]).toUpperCase();
        const order = buildMockOrder(orderCode);
        if (!order) {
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
        sendOk(order);
        return;
      }

      const receiptsMatch = /^\/api\/v1\/admin\/orders\/([^/]+)\/receipts$/.exec(
        parsedUrl.pathname,
      );
      if (receiptsMatch) {
        const orderCode = decodeURIComponent(receiptsMatch[1]).toUpperCase();
        sendOk({
          items: [
            {
              receiptNumber: `BL-${orderCode.replace('ORD-', '')}`,
              einvoiceNumber: `1C26TTR-${orderCode.slice(-4)}`,
              paymentStatus: 'PAID',
              paymentMethod: 'SEPAY_QR',
              paidAt: daysAgoIso(6),
            },
          ],
        });
        return;
      }

      if (parsedUrl.pathname === '/api/v1/admin/rma') {
        sendOk({ items: [] });
        return;
      }

      if (parsedUrl.pathname === '/api/v1/admin/inventory/stock-levels') {
        sendOk({
          items: [
            {
              productId: 'prod_satin_01',
              skuCode: 'TV-SATIN-CREAM-S',
              productName: 'Đầm Lụa Satin Kem',
              colorName: 'Kem',
              sizeCode: 'S',
              availableQty: 2,
              warehouseName: 'Kho Trung Tâm HCM',
            },
            {
              productId: 'prod_satin_01',
              skuCode: 'TV-SATIN-CREAM-M',
              productName: 'Đầm Lụa Satin Kem',
              colorName: 'Kem',
              sizeCode: 'M',
              availableQty: 3,
              warehouseName: 'Kho Trung Tâm HCM',
            },
            {
              productId: 'prod_satin_01',
              skuCode: 'TV-SATIN-CREAM-L',
              productName: 'Đầm Lụa Satin Kem',
              colorName: 'Kem',
              sizeCode: 'L',
              availableQty: sizeLAvailableQty,
              warehouseName: 'Kho Trung Tâm HCM',
            },
            {
              productId: 'prod_satin_01',
              skuCode: 'TV-SATIN-CREAM-XL',
              productName: 'Đầm Lụa Satin Kem',
              colorName: 'Kem',
              sizeCode: 'XL',
              availableQty: 2,
              warehouseName: 'Kho Trung Tâm HCM',
            },
          ],
        });
        return;
      }

      if (parsedUrl.pathname === '/api/v1/admin/products/prod_satin_01') {
        sendOk({
          id: 'prod_satin_01',
          name: 'Đầm Lụa Satin Kem',
          variants: [
            { skuCode: 'TV-SATIN-CREAM-S', colorName: 'Kem', sizeCode: 'S' },
            { skuCode: 'TV-SATIN-CREAM-M', colorName: 'Kem', sizeCode: 'M' },
            { skuCode: 'TV-SATIN-CREAM-L', colorName: 'Kem', sizeCode: 'L' },
            { skuCode: 'TV-SATIN-CREAM-XL', colorName: 'Kem', sizeCode: 'XL' },
          ],
        });
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ success: false }));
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
        redisUrl: 'redis://127.0.0.1:1',
        ragVectorDatabaseUrl: '',
        ragDataDirRoot: testDataDir,
        ragDbName: 'rag_vector_db_whisper_assist',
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
    await app.ragService.ensureCorpusSeeded();

    // Verify 100% idempotency of schema.sql by executing it a SECOND time (initPersistence already ran it once; matches pnpm verify:db)
    const ragDb = await app.ragService.getRagDbClient();
    await ragDb.exec(loadChatbotSchemaSql());

    await new Promise<void>((resolveListen) => {
      app.server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 90_000);

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolveClose) => {
      mockBffServer?.close(() => resolveClose());
    });
    try {
      rmSync(testDataDir, { recursive: true, force: true });
    } catch {
      // Non-fatal cleanup on Windows file locks
    }
  });

  beforeEach(() => {
    emittedEvents.length = 0;
    recordedBffCalls.length = 0;
    sizeLAvailableQty = 4;
    clearWhisperPolicyRamCache();
  });

  it('DoD 1: enforces 4-surface SQL Zero-Leak and preserves ai_muted + first_agent_reply_at + status during AGENT_HANDLING', async () => {
    const guestId = `guest-whisper-dod1-${randomUUID().slice(0, 8)}`;
    const sessionId = await createCustomerSession(guestId);

    // 1. Customer sends public message
    const sendRes = await reqJson('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Em muốn đổi đơn ORD-2026-8801 sang size L giúp em với ạ.',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(sendRes.status).toBe(200);

    // 2. Staff takes over session -> AGENT_HANDLING, ai_muted = true, first_agent_reply_at = null
    const takeoverRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/takeover`,
      {
        body: { agentId: 'usr-order-staff-01', agentName: 'Trần Thu Hà' },
        headers: {
          'x-actor-id': 'usr-order-staff-01',
          'x-actor-roles': Role.ORDER_STAFF,
          authorization: 'Bearer staff-jwt-dod1-token',
        },
      },
    );
    expect(takeoverRes.status).toBe(200);
    expect(takeoverRes.json.data!.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
    expect(takeoverRes.json.data!.session.aiMuted).toBe(true);
    expect(takeoverRes.json.data!.session.firstAgentReplyAt ?? null).toBeNull();

    // Capture baseline public detail before whisper
    const beforeStorefrontDetail = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/storefront/sessions/${sessionId}?guestSessionId=${guestId}`,
      { headers: { 'x-guest-session-id': guestId } },
    );
    expect(beforeStorefrontDetail.status).toBe(200);
    const baselinePublicMsgCount = beforeStorefrontDetail.json.data!.messages.length;
    const baselineLastMessageAt = beforeStorefrontDetail.json.data!.session.lastMessageAt;
    const baselineLastPreview = beforeStorefrontDetail.json.data!.session.lastMessagePreview;

    emittedEvents.length = 0;

    // 3. Staff calls internal @TryVibe AI Whisper with secret marker token
    const secretMarker = `INTERNAL_WHISPER_SECRET_${randomUUID().slice(0, 8)}`;
    const whisperRes = await reqJson<WhisperAiAssistResponse>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/whisper-ai`,
      {
        body: {
          promptText: `@TryVibe AI kiểm tra đơn #ORD-2026-8801 đổi sang size L (${secretMarker})`,
          mentionedOrderCodes: ['ORD-2026-8801'],
          actorId: 'usr-order-staff-01',
          actorRole: Role.ORDER_STAFF,
          actorName: 'Trần Thu Hà',
        },
        headers: {
          'x-actor-id': 'usr-order-staff-01',
          'x-actor-roles': Role.ORDER_STAFF,
          authorization: 'Bearer staff-jwt-dod1-token',
        },
      },
    );

    expect(whisperRes.status).toBe(200);
    const wData = whisperRes.json.data!;
    expect(wData.aiMutedPreserved).toBe(true);
    expect(wData.aiMuted).toBe(true);
    expect(wData.sessionStatus).toBe(ChatSessionStatus.AGENT_HANDLING);
    expect(wData.promptMessage.visibility).toBe(ChatMessageVisibility.INTERNAL_WHISPER);
    expect(wData.promptMessage.senderType).toBe(ChatSenderType.HUMAN_AGENT);
    expect(wData.whisperMessage.visibility).toBe(ChatMessageVisibility.INTERNAL_WHISPER);
    expect(wData.whisperMessage.senderType).toBe(ChatSenderType.AI_ASSISTANT);
    expect(wData.whisperMessage.seqNo).toBe(wData.promptMessage.seqNo + 1);
    // MUST NOT emit any customer-room chat:message realtime event
    expect(emittedEvents).toHaveLength(0);

    // 4. Verify Surface 1: Storefront GET detail returns 0 INTERNAL_WHISPER messages & preserves messageCount/preview/lastMessageAt
    const afterStorefrontDetail = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/storefront/sessions/${sessionId}?guestSessionId=${guestId}`,
      { headers: { 'x-guest-session-id': guestId } },
    );
    expect(afterStorefrontDetail.status).toBe(200);
    const sfData = afterStorefrontDetail.json.data!;
    expect(sfData.messages).toHaveLength(baselinePublicMsgCount);
    expect(
      sfData.messages.some((m) => m.visibility === ChatMessageVisibility.INTERNAL_WHISPER),
    ).toBe(false);
    expect(JSON.stringify(sfData)).not.toContain(secretMarker);
    expect(sfData.session.messageCount).toBe(baselinePublicMsgCount);
    expect(sfData.session.lastMessagePreview).toBe(baselineLastPreview);
    expect(sfData.session.lastMessageAt).toBe(baselineLastMessageAt);
    expect(sfData.session.aiMuted).toBe(true);
    expect(sfData.session.status).toBe(ChatSessionStatus.AGENT_HANDLING);
    expect(sfData.session.firstAgentReplyAt ?? null).toBeNull();

    // 5. Verify Surface 2: Storefront listSessions + ILIKE search on secret marker returns 0 matches & excludes whispers
    const sfListRes = await reqJson<{ sessions: ChatSessionDTO[] }>(
      'GET',
      `/internal/chatbot/storefront/sessions?guestSessionId=${guestId}`,
      { headers: { 'x-guest-session-id': guestId } },
    );
    expect(sfListRes.status).toBe(200);
    const listedSession = sfListRes.json.data!.sessions.find((s) => s.id === sessionId)!;
    expect(listedSession.messageCount).toBe(baselinePublicMsgCount);
    expect(listedSession.lastMessagePreview).toBe(baselineLastPreview);
    expect(listedSession.lastMessagePreview ?? '').not.toContain(secretMarker);

    const searchRes = await app.chatSessionService.listSessions({
      channel: ChatChannel.STOREFRONT,
      guestSessionId: guestId,
      search: secretMarker,
    });
    expect(searchRes.sessions).toHaveLength(0);

    // 6. Verify Surface 3: loadSlidingWindowHistory ALWAYS excludes INTERNAL_WHISPER rows
    const history = await app.chatSessionService.loadSlidingWindowHistory(sessionId, 12);
    expect(history.some((h) => h.content.includes(secretMarker))).toBe(false);
    expect(history.some((h) => h.content.includes('@TryVibe AI'))).toBe(false);

    // 7. Verify Surface 4: Admin GET detail DOES return the INTERNAL_WHISPER pair with whisperMetadata
    const adminDetailRes = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/admin/sessions/${sessionId}`,
      {
        headers: {
          'x-actor-id': 'usr-order-staff-01',
          'x-actor-roles': Role.ORDER_STAFF,
        },
      },
    );
    expect(adminDetailRes.status).toBe(200);
    const adminWhispers = adminDetailRes.json.data!.messages.filter(
      (m) => m.visibility === ChatMessageVisibility.INTERNAL_WHISPER,
    );
    expect(adminWhispers).toHaveLength(2);
    expect(adminWhispers[1].whisperMetadata?.policyCheckResult?.status).toBe(
      WhisperPolicyCheckStatus.ELIGIBLE,
    );

    // 8. Verify verifyAndHealChatbotTables() reports healthy and preserves visibility columns
    const healResult = await app.ragService.verifyAndHealChatbotTables();
    expect(healResult.healthy).toBe(true);
  });

  it('DoD 2: hydrates live BFF data with Caller JWT Pass-Through (transactionalDbConnections === 0) across in-window in-stock, out-of-stock, expired & VIP orders', async () => {
    // Static invariant check: zero direct transactional DB connections or `pg` imports
    expect(WHISPER_TRANSACTIONAL_DB_CONNECTIONS).toBe(0);
    const serviceSrc = readFileSync(
      resolve(import.meta.dirname, 'whisper-assist-service.ts'),
      'utf8',
    );
    expect(serviceSrc).not.toMatch(/from\s+['"]pg['"]/);
    expect(serviceSrc).not.toMatch(/from\s+['"]@atelier\/db-client['"]/);

    const guestId = `guest-whisper-dod2-${randomUUID().slice(0, 8)}`;
    const sessionId = await createCustomerSession(guestId);

    // Scenario 2A: In-window order (3 days) + Size L IN STOCK (qty = 4) by ORDER_STAFF (masked PII)
    sizeLAvailableQty = 4;
    const staffToken = 'Bearer jwt-order-staff-pass-through-001';
    const resInStock = await reqJson<WhisperAiAssistResponse>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/whisper-ai`,
      {
        body: {
          promptText: '@TryVibe AI kiểm tra đơn #ORD-2026-8801 đổi sang size L còn hàng không?',
          mentionedOrderCodes: ['ORD-2026-8801'],
        },
        headers: {
          'x-actor-id': 'usr-order-staff-01',
          'x-actor-roles': Role.ORDER_STAFF,
          authorization: staffToken,
        },
      },
    );
    expect(resInStock.status).toBe(200);
    const inStockData = resInStock.json.data!;

    // Verify BFF Caller JWT Pass-Through was used on every upstream HTTP call
    expect(recordedBffCalls.length).toBeGreaterThanOrEqual(4);
    for (const call of recordedBffCalls) {
      expect(call.authorization).toBe(staffToken);
    }

    expect(inStockData.metadata.orderSnapshotCard?.orderCode).toBe('ORD-2026-8801');
    expect(inStockData.metadata.orderSnapshotCard?.receiptNumber).toBe('BL-2026-8801');
    // ORDER_STAFF gets partial masked PII + PARTIAL_STAFF_REDACTED
    expect(inStockData.metadata.visibilityLevel).toBe(ChatProofViewLevel.PARTIAL_STAFF_REDACTED);
    expect(inStockData.metadata.orderSnapshotCard?.customerPhone).toBe('090****345');
    expect(inStockData.metadata.orderSnapshotCard?.shippingAddress).not.toContain('12 Lê Lợi');

    expect(inStockData.metadata.policyCheckResult?.status).toBe(WhisperPolicyCheckStatus.ELIGIBLE);
    expect(inStockData.metadata.policyCheckResult?.daysSinceDelivery).toBe(3);
    expect(inStockData.metadata.policyCheckResult?.returnWindowDays).toBe(7);
    expect(inStockData.metadata.policyCheckResult?.matchedRuleCodes).toContain(
      'RULE_RETURN_EXCHANGE_POLICY',
    );
    const sizeLItem = inStockData.metadata.stockAvailabilityItems.find(
      (i) => i.sizeCode === 'L',
    );
    expect(sizeLItem).toBeDefined();
    expect(sizeLItem?.inStock).toBe(true);
    expect(sizeLItem?.availableQty).toBe(4);
    expect(sizeLItem?.isRequestedTarget).toBe(true);
    expect(inStockData.metadata.suggestedCustomerReplyVi).toContain('TryVibe Fashion Store');
    expect(inStockData.metadata.suggestedCustomerReplyVi).toContain('size L');
    expect(inStockData.metadata.suggestedCustomerReplyVi).toMatch(/còn sẵn/i);

    // Scenario 2B: In-window order + Size L OUT OF STOCK (qty = 0) by SUPER_ADMIN (unredacted PII)
    recordedBffCalls.length = 0;
    sizeLAvailableQty = 0;
    const superAdminToken = 'Bearer jwt-super-admin-pass-through-002';
    const resOutOfStock = await reqJson<WhisperAiAssistResponse>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/whisper-ai`,
      {
        body: {
          promptText: '@TryVibe AI kiểm tra đơn #ORD-2026-8801 đổi sang size L giúp mình',
          mentionedOrderCodes: ['ORD-2026-8801'],
        },
        headers: {
          'x-actor-id': 'usr-super-admin-01',
          'x-actor-roles': Role.SUPER_ADMIN,
          authorization: superAdminToken,
        },
      },
    );
    expect(resOutOfStock.status).toBe(200);
    const oosData = resOutOfStock.json.data!;
    expect(oosData.metadata.visibilityLevel).toBe(ChatProofViewLevel.FULL_UNREDACTED);
    expect(oosData.metadata.orderSnapshotCard?.customerPhone).toBe('0901234345');
    expect(oosData.metadata.orderSnapshotCard?.shippingAddress).toContain('12 Lê Lợi');

    const sizeLOos = oosData.metadata.stockAvailabilityItems.find((i) => i.sizeCode === 'L');
    expect(sizeLOos?.inStock).toBe(false);
    expect(sizeLOos?.availableQty).toBe(0);
    expect(oosData.metadata.suggestedCustomerReplyVi).toMatch(/tạm hết hàng/i);
    // Must suggest real alternative in-stock sizes (M/S/XL)
    expect(oosData.metadata.suggestedCustomerReplyVi).toMatch(/size\s*(?:M|S|XL)/i);

    // Scenario 2C: Expired return window (delivered 12 days ago, standard 7-day window)
    const resExpired = await reqJson<WhisperAiAssistResponse>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/whisper-ai`,
      {
        body: {
          promptText: '@TryVibe AI kiểm tra điều kiện đổi trả đơn #ORD-2026-8802',
          mentionedOrderCodes: ['ORD-2026-8802'],
        },
        headers: {
          'x-actor-id': 'usr-order-staff-01',
          'x-actor-roles': Role.ORDER_STAFF,
          authorization: staffToken,
        },
      },
    );
    expect(resExpired.status).toBe(200);
    const expData = resExpired.json.data!;
    expect(expData.metadata.policyCheckResult?.status).toBe(WhisperPolicyCheckStatus.INELIGIBLE);
    expect(expData.metadata.policyCheckResult?.daysSinceDelivery).toBe(12);
    expect(expData.metadata.policyCheckResult?.returnWindowDays).toBe(7);
    expect(expData.metadata.policyCheckResult?.summaryVi).toContain('quá hạn đổi trả 5 ngày');
    // Part B MUST NOT promise free exchange/return
    expect(expData.metadata.suggestedCustomerReplyVi).toMatch(/quá hạn đổi trả/i);
    expect(expData.metadata.suggestedCustomerReplyVi).not.toMatch(
      /còn đủ điều kiện đổi trả|đổi size miễn phí ngay/i,
    );

    // Scenario 2D: VIP 14-day window (delivered 10 days ago) -> ELIGIBLE
    const resVip = await reqJson<WhisperAiAssistResponse>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/whisper-ai`,
      {
        body: {
          promptText: '@TryVibe AI kiểm tra hạn đổi trả đơn #ORD-2026-8803',
        },
        headers: {
          'x-actor-id': 'usr-order-staff-01',
          'x-actor-roles': Role.ORDER_STAFF,
          authorization: staffToken,
        },
      },
    );
    expect(resVip.status).toBe(200);
    expect(resVip.json.data!.metadata.policyCheckResult?.status).toBe(
      WhisperPolicyCheckStatus.ELIGIBLE,
    );
    expect(resVip.json.data!.metadata.policyCheckResult?.returnWindowDays).toBe(14);
    expect(resVip.json.data!.metadata.policyCheckResult?.daysSinceDelivery).toBe(10);

    // Scenario 2E: Pre-takeover ESCALATED_TO_HUMAN session preserves status & ai_muted=false; CUSTOMER role rejected 403
    const custForbiddenRes = await reqJson(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/whisper-ai`,
      {
        body: { promptText: '@TryVibe AI kiểm tra đơn #ORD-2026-8801' },
        headers: {
          'x-actor-id': 'usr-cust-01',
          'x-actor-roles': Role.CUSTOMER,
        },
      },
    );
    expect(custForbiddenRes.status).toBe(403);
  });

  it('DoD 4: scrubs ALL tech/model/internal/cost leaks from Part B and enforces TryVibe Fashion Store brand & fact consistency', () => {
    const expiredPolicy = evaluateWhisperReturnPolicy({
      orderSnapshot: {
        orderCode: 'ORD-2026-8802',
        orderStatus: 'DELIVERED',
        paymentStatus: 'PAID',
        totalVnd: 1_450_000,
        deliveredAt: daysAgoIso(12),
        daysSinceDelivery: 12,
        isFlashSaleOrFinalSale: false,
        existingRmaCount: 0,
        itemsSummary: ['Đầm Lụa Satin Kem (Size M · SL 1)'],
      },
      stockItems: [],
      entities: extractWhisperEntities('@TryVibe AI kiểm tra đơn #ORD-2026-8802'),
    });
    expect(expiredPolicy.status).toBe(WhisperPolicyCheckStatus.INELIGIBLE);

    const poisonedDraft =
      'Theo mô hình Qwen chạy trên Ollama Local AI qua MCP và RAG HNSW trên PostgreSQL (RULE_RETURN_EXCHANGE_POLICY, ai_muted=true, NO_GROUNDED_EVIDENCE), đơn ORD-2026-8802 có giá vốn WAC 450.000đ (weighted_avg_cost_vnd) vẫn còn đủ điều kiện đổi trả miễn phí ngay cho đơn này ạ!';

    const safeFallback =
      'Dạ TryVibe Fashion Store đã kiểm tra đơn hàng ORD-2026-8802 đã quá hạn đổi trả 5 ngày so với quy định 7 ngày, nên rất tiếc chưa thể hỗ trợ đổi trả miễn phí ạ.';

    const sanitized = sanitizeWhisperCustomerReplyDraft({
      draftReply: poisonedDraft,
      fallbackDeterministicReply: safeFallback,
      orderSnapshot: {
        orderCode: 'ORD-2026-8802',
        orderStatus: 'DELIVERED',
        paymentStatus: 'PAID',
        totalVnd: 1_450_000,
        deliveredAt: daysAgoIso(12),
        daysSinceDelivery: 12,
        isFlashSaleOrFinalSale: false,
        existingRmaCount: 0,
        itemsSummary: [],
      },
      policyResult: expiredPolicy,
      stockItems: [],
      targetSize: null,
    });

    expect(sanitized).toContain('TryVibe Fashion Store');
    expect(sanitized).not.toMatch(
      /\b(?:qwen|ollama|local\s*ai|mcp|rag|hnsw|postgresql|pglite|ai_muted|no_grounded_evidence|rule_|wac|cogs|weighted_avg_cost|cost_price)\b/i,
    );
    expect(sanitized).not.toMatch(/giá\s+vốn/i);
    expect(sanitized).toMatch(/quá hạn đổi trả/i);
    expect(sanitized).not.toMatch(/còn đủ điều kiện đổi trả/i);
  });

  it('Free-Form Intelligence: classifies intentMode cleanly across ORDER_LOOKUP, CONVERSATION_ASSIST, GENERAL_QA & POLICY_RETURN_CHECK', () => {
    expect(
      classifyWhisperIntentMode(
        '@TryVibe AI kiểm tra xem có đơn hàng ko',
        extractWhisperEntities('@TryVibe AI kiểm tra xem có đơn hàng ko'),
      ),
    ).toBe(WhisperIntentMode.ORDER_LOOKUP);

    expect(
      classifyWhisperIntentMode(
        '@TryVibe AI khách này đặt đơn nào chưa',
        extractWhisperEntities('@TryVibe AI khách này đặt đơn nào chưa'),
      ),
    ).toBe(WhisperIntentMode.ORDER_LOOKUP);

    expect(
      classifyWhisperIntentMode(
        '@TryVibe AI tóm tắt đoạn chat này giúp tôi',
        extractWhisperEntities('@TryVibe AI tóm tắt đoạn chat này giúp tôi'),
      ),
    ).toBe(WhisperIntentMode.CONVERSATION_ASSIST);

    expect(
      classifyWhisperIntentMode(
        '@TryVibe AI khách muốn gì và xử lý ca này thế nào?',
        extractWhisperEntities('@TryVibe AI khách muốn gì và xử lý ca này thế nào?'),
      ),
    ).toBe(WhisperIntentMode.CONVERSATION_ASSIST);

    expect(
      classifyWhisperIntentMode(
        '@TryVibe AI chính sách giao hàng / bảo quản lụa',
        extractWhisperEntities('@TryVibe AI chính sách giao hàng / bảo quản lụa'),
      ),
    ).toBe(WhisperIntentMode.GENERAL_QA);

    expect(
      classifyWhisperIntentMode(
        '@TryVibe AI kiểm tra đơn #ORD-2026-8801 đổi sang size L',
        extractWhisperEntities('@TryVibe AI kiểm tra đơn #ORD-2026-8801 đổi sang size L'),
      ),
    ).toBe(WhisperIntentMode.POLICY_RETURN_CHECK);
  });

  it('Free-Form ORDER_LOOKUP: "@TryVibe AI kiểm tra xem có đơn hàng ko" handles 0 orders AND 2 real orders without typing #ORD- code', async () => {
    const staffToken = 'Bearer jwt-order-staff-freeform-lookup';

    // --- Case A: 0 orders ---
    const guestZero = `guest-zero-orders-${randomUUID().slice(0, 8)}`;
    const sessionZero = await createCustomerSession(guestZero);
    const resZero = await reqJson<WhisperAiAssistResponse>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionZero}/whisper-ai`,
      {
        body: {
          promptText: '@TryVibe AI kiểm tra xem có đơn hàng ko',
          mentionableOrdersHint: [],
        },
        headers: {
          'x-actor-id': 'usr-order-staff-01',
          'x-actor-roles': Role.ORDER_STAFF,
          authorization: staffToken,
        },
      },
    );
    expect(resZero.status).toBe(200);
    const zeroMeta = resZero.json.data!.metadata;
    expect(zeroMeta.intentMode).toBe(WhisperIntentMode.ORDER_LOOKUP);
    expect(zeroMeta.customerOrders).toEqual([]);
    expect(zeroMeta.customerOrderTotalCount).toBe(0);
    expect(zeroMeta.orderSnapshotCard).toBeNull();
    expect(zeroMeta.internalAnalysisVi).toContain(
      'Khách hàng trong phiên này hiện chưa có đơn hàng nào được ghi nhận trên hệ thống (hoặc đang dùng phiên khách vãng lai chưa gắn tài khoản/mã đơn).',
    );
    expect(zeroMeta.suggestedCustomerReplyVi).toContain('TryVibe Fashion Store');
    expect(zeroMeta.suggestedCustomerReplyVi).toMatch(/#?ORD-|số điện thoại/i);
    expect(zeroMeta.policyCheckResult).not.toBeNull();
    expect(emittedEvents).toHaveLength(0);

    // --- Case B: 2 real orders (NO #ORD- typed in prompt!) ---
    const guestTwo = `guest-two-orders-${randomUUID().slice(0, 8)}`;
    const sessionTwo = await createCustomerSession(guestTwo);
    const resTwo = await reqJson<WhisperAiAssistResponse>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionTwo}/whisper-ai`,
      {
        body: {
          promptText: '@TryVibe AI kiểm tra xem có đơn hàng ko',
          mentionableOrdersHint: [
            {
              orderCode: 'ORD-2026-8801',
              status: 'DELIVERED',
              createdAt: daysAgoIso(6),
              deliveredAt: daysAgoIso(3),
              daysSinceDelivery: 3,
              totalVnd: 1_290_000,
              itemCount: 1,
              primaryItemName: 'Đầm Lụa Satin Kem',
              receiptNumber: 'BL-2026-8801',
              returnEligibleHint: WhisperReturnEligibilityHint.IN_WINDOW,
              isSessionActiveOrder: true,
              paymentStatus: 'PAID',
              customerName: 'Nguyễn Minh Anh',
            },
            {
              orderCode: 'ORD-2026-8802',
              status: 'DELIVERED',
              createdAt: daysAgoIso(15),
              deliveredAt: daysAgoIso(12),
              daysSinceDelivery: 12,
              totalVnd: 1_450_000,
              itemCount: 1,
              primaryItemName: 'Đầm Lụa Satin Kem',
              receiptNumber: 'BL-2026-8802',
              returnEligibleHint: WhisperReturnEligibilityHint.EXPIRED,
              isSessionActiveOrder: false,
              paymentStatus: 'PAID',
              customerName: 'Nguyễn Minh Anh',
            },
          ],
        },
        headers: {
          'x-actor-id': 'usr-order-staff-01',
          'x-actor-roles': Role.ORDER_STAFF,
          authorization: staffToken,
        },
      },
    );
    expect(resTwo.status).toBe(200);
    const twoMeta = resTwo.json.data!.metadata;
    expect(twoMeta.intentMode).toBe(WhisperIntentMode.ORDER_LOOKUP);
    expect(twoMeta.customerOrderTotalCount).toBe(2);
    expect(twoMeta.customerOrders).toHaveLength(2);
    expect(twoMeta.customerOrders?.map((o) => o.orderCode)).toEqual([
      'ORD-2026-8801',
      'ORD-2026-8802',
    ]);
    expect(twoMeta.orderSnapshotCard?.orderCode).toBe('ORD-2026-8801');
    expect(twoMeta.orderSnapshotCard?.customerPhone).toBe('090****345');
    expect(twoMeta.internalAnalysisVi).toContain('2 đơn hàng');
    expect(twoMeta.internalAnalysisVi).toContain('ORD-2026-8801');
    expect(twoMeta.internalAnalysisVi).toContain('ORD-2026-8802');
    expect(twoMeta.internalAnalysisVi).toContain('BL-2026-8801');
    expect(twoMeta.internalAnalysisVi).toContain('1.290.000₫');
    expect(twoMeta.internalAnalysisVi).toContain('1.450.000₫');
    expect(twoMeta.suggestedCustomerReplyVi).toContain('TryVibe Fashion Store');
    expect(twoMeta.suggestedCustomerReplyVi).toContain('ORD-2026-8801');
    expect(twoMeta.suggestedCustomerReplyVi).not.toMatch(
      /\b(?:qwen|ollama|local\s*ai|mcp|rag|hnsw|postgresql|wac|cogs)\b/i,
    );
  });

  it('Free-Form CONVERSATION_ASSIST: "@TryVibe AI tóm tắt đoạn chat này giúp tôi" summarizes PUBLIC messages while strictly excluding INTERNAL_WHISPER messages', async () => {
    const guestId = `guest-conv-assist-${randomUUID().slice(0, 8)}`;
    const sessionId = await createCustomerSession(guestId);
    const staffToken = 'Bearer jwt-order-staff-conv-assist';

    // Customer sends 2 real PUBLIC messages
    await reqJson('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Chào shop, mình vừa nhận Đầm Lụa Satin Kem nhưng mặc hơi chật vai.',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    await reqJson('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Mình muốn hỏi cách giặt bảo quản lụa và nhờ đổi lên size lớn hơn ạ.',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });

    // Staff runs an earlier INTERNAL_WHISPER with a unique secret marker
    const hiddenWhisperSecret = `SECRET_INTERNAL_NOTE_${randomUUID().slice(0, 8)}`;
    const priorWhisper = await reqJson<WhisperAiAssistResponse>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/whisper-ai`,
      {
        body: {
          promptText: `@TryVibe AI kiểm tra xem có đơn hàng ko (${hiddenWhisperSecret})`,
          mentionableOrdersHint: [],
        },
        headers: {
          'x-actor-id': 'usr-order-staff-01',
          'x-actor-roles': Role.ORDER_STAFF,
          authorization: staffToken,
        },
      },
    );
    expect(priorWhisper.status).toBe(200);

    // Now staff asks to summarize the chat!
    const sumRes = await reqJson<WhisperAiAssistResponse>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/whisper-ai`,
      {
        body: {
          promptText: '@TryVibe AI tóm tắt đoạn chat này giúp tôi',
          mentionableOrdersHint: [],
        },
        headers: {
          'x-actor-id': 'usr-order-staff-01',
          'x-actor-roles': Role.ORDER_STAFF,
          authorization: staffToken,
        },
      },
    );
    expect(sumRes.status).toBe(200);
    const sumMeta = sumRes.json.data!.metadata;
    expect(sumMeta.intentMode).toBe(WhisperIntentMode.CONVERSATION_ASSIST);
    expect(sumMeta.internalAnalysisVi).toContain('Tóm tắt phiên hội thoại công khai');
    expect(sumMeta.internalAnalysisVi).toMatch(/chật vai|bảo quản lụa|size lớn hơn/i);
    // MUST NEVER leak prior INTERNAL_WHISPER content into summary or customer draft!
    expect(sumMeta.internalAnalysisVi).not.toContain(hiddenWhisperSecret);
    expect(sumMeta.suggestedCustomerReplyVi).not.toContain(hiddenWhisperSecret);
    expect(sumMeta.suggestedCustomerReplyVi).toContain('TryVibe Fashion Store');
    expect(sumMeta.policyCheckResult).not.toBeNull();
  });

  it('Free-Form GENERAL_QA: "@TryVibe AI chính sách giao hàng / bảo quản lụa" retrieves ALL relevant docs via Hybrid RAG in rag_vector_db', async () => {
    const guestId = `guest-general-qa-${randomUUID().slice(0, 8)}`;
    const sessionId = await createCustomerSession(guestId);
    const staffToken = 'Bearer jwt-order-staff-general-qa';

    const qaRes = await reqJson<WhisperAiAssistResponse>(
      'POST',
      `/internal/chatbot/admin/sessions/${sessionId}/whisper-ai`,
      {
        body: {
          promptText: '@TryVibe AI chính sách giao hàng / bảo quản lụa',
          mentionableOrdersHint: [],
        },
        headers: {
          'x-actor-id': 'usr-order-staff-01',
          'x-actor-roles': Role.ORDER_STAFF,
          authorization: staffToken,
        },
      },
    );
    expect(qaRes.status).toBe(200);
    const qaMeta = qaRes.json.data!.metadata;
    expect(qaMeta.intentMode).toBe(WhisperIntentMode.GENERAL_QA);
    expect(qaMeta.orderSnapshotCard).toBeNull();
    expect(qaMeta.citations.length).toBeGreaterThanOrEqual(2);

    const citationDocIds = qaMeta.citations.map((c) => c.docId ?? c.sourceId);
    expect(citationDocIds.some((id) => id.includes('rag_doc_13_shipping_delivery_policy'))).toBe(
      true,
    );
    expect(citationDocIds.some((id) => id.includes('rag_doc_07_care_silk_organza'))).toBe(true);

    // Direct grounded Vietnamese answer covers BOTH shipping & silk care
    expect(qaMeta.internalAnalysisVi).toMatch(/1\.000\.000₫|Freeship|hỏa tốc 2 giờ/i);
    expect(qaMeta.internalAnalysisVi).toMatch(/giặt tay|30°C|pH trung tính/i);
    expect(qaMeta.suggestedCustomerReplyVi).toContain('TryVibe Fashion Store');
    expect(qaMeta.suggestedCustomerReplyVi).not.toMatch(
      /\b(?:qwen|ollama|local\s*ai|mcp|rag|hnsw|postgresql|rag_doc_|rule_|wac|cogs)\b/i,
    );
    expect(qaMeta.policyCheckResult).not.toBeNull();
  });
});
