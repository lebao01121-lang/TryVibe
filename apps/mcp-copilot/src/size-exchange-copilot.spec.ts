import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SIZE_EXCHANGE_RAG_RULE_CARD_ID } from '@atelier/ai-harness';
import {
  ChatSessionStatus,
  McpToolName,
  Role,
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  type ChatMessageDTO,
  type ChatSessionDTO,
  type ChatSessionDetailDTO,
  type EvaluateSizeExchangeResponse,
  type InternalChatRealtimeEvent,
  type SizeExchangeCandidateCard,
  type WhisperAiAssistResponse,
} from '@atelier/contracts';
import { loadConfig } from './config.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';
import {
  buildGuestSizeExchangeReplyVi,
  buildSizeExchangeReplyVi,
  detectSizeFitExchangeIntent,
  extractSizeExchangeMeasurements,
} from './size-exchange-intent.js';
import { clearWhisperPolicyRamCache } from './whisper-assist-service.js';

interface RecordedBffCall {
  method: string;
  url: string;
  authorization: string | null;
  body: Record<string, unknown> | null;
}

const FORBIDDEN_CUSTOMER_LEAK_RE =
  /\b(?:qwen(?:[\w.:-]*)?|ollama|local\s*ai|mcp|rag|hnsw|pgvector|pglite|postgresql|rma_request(?:ed)?|no_grounded_evidence|ai_muted|cost_?price(?:_?vnd)?|weighted_?avg_?cost(?:_?vnd)?|unit_?cost(?:_?vnd)?|wac|cogs|gmroi)\b/i;

const DEFECT_PHOTO_DEMAND_RE =
  /(?:chụp\s+(?:lại\s+)?ảnh\s+(?:vết\s+rách|sản\s+phẩm\s+lỗi|lỗi\s+sản\s+phẩm)|gửi\s+(?:thêm\s+)?ảnh\s+(?:vết\s+rách|sản\s+phẩm\s+lỗi|lỗi))/i;

function makeCard(
  overrides: Partial<SizeExchangeCandidateCard> & {
    resolutionStatus: SizeExchangeResolutionStatus;
  },
): SizeExchangeCandidateCard {
  return {
    type: 'SIZE_EXCHANGE_CARD',
    orderId: 'ord_uuid_9001',
    orderCode: 'ORD-2026-9001',
    orderItemId: 'oi_shirt_01',
    productId: 'prod_shirt_01',
    productName: 'Áo Sơ Mi Lụa Trắng Cổ Điển',
    productSlug: 'ao-so-mi-lua-trang-co-dien',
    productImageUrl: '/storage/atelier-public/seed/ao-so-mi-trang.webp',
    colorName: 'Trắng Ngà',
    currentSkuId: 'sku_shirt_white_m',
    currentSkuCode: 'TV-SOMI-TRANG-M',
    currentSize: 'M',
    targetSize: 'L',
    targetSkuId: 'sku_shirt_white_l',
    targetSkuCode: 'TV-SOMI-TRANG-L',
    availableQty: 6,
    sameColorInStock: true,
    isFreeSize: false,
    boundaryReached: false,
    boundaryDirection: null,
    remainingReturnDays: 4,
    daysSinceDelivery: 3,
    exchangeWindowDays: 7,
    remainingExchangeableQty: 1,
    priceDifferenceVnd: 0,
    fitDirection: SizeExchangeFitDirection.LARGER,
    existingRmaCode: null,
    existingRmaStatus: null,
    selectableItems: [],
    alternativeSizesInStock: [
      {
        skuId: 'sku_shirt_white_xl',
        skuCode: 'TV-SOMI-TRANG-XL',
        sizeCode: 'XL',
        availableQty: 3,
        priceDifferenceVnd: 0,
      },
    ],
    alternativeColorsInStock: [],
    policySummaryVi: 'Đổi size trong 7 ngày kể từ ngày giao hàng, sản phẩm còn nguyên tem mác.',
    submittedRmaCode: null,
    submittedRmaStatus: null,
    ...overrides,
  };
}

describe('Stage 3 (`apps/mcp-copilot`) — End-to-End Chatbot Size Exchange (DoD 1–5)', () => {
  const suiteRootDir = resolve(
    process.cwd(),
    '../../.project-data/tmp',
    `size-exchange-copilot-spec-${randomUUID().slice(0, 8)}`,
  );
  const ragDataDir = join(suiteRootDir, 'pgdata');
  const snapshotPath = join(suiteRootDir, 'backups', 'rag-documents-snapshot.json');
  const recoveryDir = join(suiteRootDir, 'pgdata-auto-recovery');
  const internalSecret = 'szex-copilot-internal-secret-32chars!';
  const piiSecret = 'szex-copilot-pii-kek-secret-32chars!!';

  const recordedBffCalls: RecordedBffCall[] = [];
  const emittedEvents: InternalChatRealtimeEvent[] = [];

  let mockBffServer: Server;
  let mockBffUrl: string;
  let app: McpCopilotApp;
  let baseUrl: string;

  // Dynamic mock BFF handler for POST /bff/v1/storefront/chat/evaluate-size-exchange
  let nextEvaluateHandler: (
    body: Record<string, unknown>,
    authHeader: string | null,
  ) => { status: number; payload: unknown } = () => ({
    status: 200,
    payload: {
      success: true,
      data: {
        resolutionStatus: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
        card: makeCard({ resolutionStatus: SizeExchangeResolutionStatus.READY_TO_EXCHANGE }),
        reasonCode: 'READY_TO_EXCHANGE',
        summaryVi: 'Sẵn sàng đổi từ Size M sang Size L.',
      },
    },
  });

  async function reqJson<T = Record<string, unknown>>(
    method: 'GET' | 'POST',
    path: string,
    options?: {
      body?: unknown;
      headers?: Record<string, string>;
    },
  ): Promise<{
    status: number;
    json: { success: boolean; data?: T; error?: Record<string, unknown> };
  }> {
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
    clearWhisperPolicyRamCache();

    const nowMs = Date.now();
    const daysAgoIso = (days: number) =>
      new Date(nowMs - days * 86_400_000 - 3_600_000).toISOString();

    mockBffServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        let body: Record<string, unknown> | null = null;
        if (rawText.trim()) {
          try {
            body = JSON.parse(rawText) as Record<string, unknown>;
          } catch {
            body = null;
          }
        }

        const url = req.url ?? '/';
        const authHeader =
          typeof req.headers.authorization === 'string' ? req.headers.authorization : null;
        recordedBffCalls.push({
          method: req.method ?? 'GET',
          url,
          authorization: authHeader,
          body,
        });

        res.setHeader('Content-Type', 'application/json');

        if (req.method === 'POST' && url.startsWith('/bff/v1/storefront/chat/evaluate-size-exchange')) {
          const out = nextEvaluateHandler(body ?? {}, authHeader);
          res.statusCode = out.status;
          res.end(JSON.stringify(out.payload));
          return;
        }

        if (req.method === 'GET' && url.startsWith('/api/v1/admin/orders/ORD-2026-9001/receipts')) {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              success: true,
              data: [
                {
                  receiptNumber: 'BL-2026-9001',
                  paymentStatus: 'PAID',
                  paymentMethod: 'SEPAY_QR',
                  paidAt: daysAgoIso(5),
                },
              ],
            }),
          );
          return;
        }

        if (req.method === 'GET' && url.startsWith('/api/v1/admin/orders/ORD-2026-9001')) {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              success: true,
              data: {
                orderCode: 'ORD-2026-9001',
                status: 'DELIVERED',
                paymentStatus: 'PAID',
                paymentMethod: 'SEPAY_QR',
                grandTotalVnd: 1_190_000,
                createdAt: daysAgoIso(5),
                paidAt: daysAgoIso(5),
                deliveredAt: daysAgoIso(3),
                loyaltyTier: 'STANDARD',
                customerName: 'Nguyễn Minh Anh',
                customerPhone: '0901234567',
                shippingAddress: '12 Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
                items: [
                  {
                    orderItemId: 'oi_shirt_01',
                    productId: 'prod_shirt_01',
                    productName: 'Áo Sơ Mi Lụa Trắng Cổ Điển',
                    skuCode: 'TV-SOMI-TRANG-M',
                    colorName: 'Trắng Ngà',
                    sizeCode: 'M',
                    qty: 1,
                    unitPriceVnd: 1_190_000,
                    isFlashSale: false,
                  },
                ],
              },
            }),
          );
          return;
        }

        if (req.method === 'GET' && url.startsWith('/api/v1/admin/rma')) {
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, data: { items: [] } }));
          return;
        }

        if (req.method === 'GET' && url.startsWith('/api/v1/admin/inventory/stock-levels')) {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              success: true,
              data: {
                items: [
                  {
                    productId: 'prod_shirt_01',
                    productName: 'Áo Sơ Mi Lụa Trắng Cổ Điển',
                    skuCode: 'TV-SOMI-TRANG-L',
                    colorName: 'Trắng Ngà',
                    sizeCode: 'L',
                    availableQty: 6,
                    warehouseName: 'Kho Hà Nội',
                    cost_price_vnd: 420_000,
                    weighted_avg_cost_vnd: 415_000,
                  },
                ],
              },
            }),
          );
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } }));
      });
    });

    await new Promise<void>((r) => mockBffServer.listen(0, '127.0.0.1', () => r()));
    const bffAddr = mockBffServer.address() as AddressInfo;
    mockBffUrl = `http://127.0.0.1:${bffAddr.port}`;

    const cfg = loadConfig({
      NODE_ENV: 'test',
      BFF_URL: mockBffUrl,
      AI_TRYON_SERVICE_URL: 'http://127.0.0.1:1',
      REDIS_URL: 'redis://127.0.0.1:1',
      MEILISEARCH_HOST: 'http://127.0.0.1:1',
      RAG_PGLITE_DATA_DIR: ragDataDir,
      RAG_DB_NAME: 'rag_vector_db_szex_spec',
      RAG_DOCUMENTS_SNAPSHOT_PATH: snapshotPath,
      RAG_PGDATA_RECOVERY_DIR: recoveryDir,
      RAG_AUTO_SEED_ON_STARTUP: 'true',
      INTERNAL_SERVICE_SECRET: internalSecret,
      CHAT_PII_ENCRYPTION_KEY: piiSecret,
    });
    cfg.ollamaOfflineMode = true;
    cfg.allowUnsignedTestJwt = true;
    cfg.piiRetentionIntervalMs = 0;

    app = createMcpCopilotServer(cfg, {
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
    await new Promise<void>((r) => mockBffServer.close(() => r()));
    rmSync(suiteRootDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    recordedBffCalls.length = 0;
  });

  // ===========================================================================
  // 1. Unit Tests — Natural Vietnamese NLU (`detectSizeFitExchangeIntent`)
  // ===========================================================================
  describe('DoD 1: Vietnamese Size Fit Exchange Intent NLU & Defect Separation', () => {
    it('detects natural Vietnamese tight complaints as LARGER with productKeyword & stepCount', () => {
      const r1 = detectSizeFitExchangeIntent(
        'Áo sơ mi mình mới mua mặc hơi chật vai, muốn đổi size lớn hơn',
      );
      expect(r1.matched).toBe(true);
      expect(r1.isDefectReport).toBe(false);
      expect(r1.fitDirection).toBe(SizeExchangeFitDirection.LARGER);
      expect(r1.productKeyword).toBe('áo sơ mi');
      expect(r1.stepCount).toBe(1);

      const r2 = detectSizeFitExchangeIntent(
        'Áo polo kích ngực bó bụng quá, tăng 2 size được không shop?',
      );
      expect(r2.matched).toBe(true);
      expect(r2.fitDirection).toBe(SizeExchangeFitDirection.LARGER);
      expect(r2.productKeyword).toBe('áo polo');
      expect(r2.stepCount).toBe(2);

      const r3 = detectSizeFitExchangeIntent(
        'Quần tây hơi ngắn quá và căng eo, lên 1 size giúp mình',
      );
      expect(r3.matched).toBe(true);
      expect(r3.fitDirection).toBe(SizeExchangeFitDirection.LARGER);
      expect(r3.productKeyword).toBe('quần tây');
      expect(r3.stepCount).toBe(1);
    });

    it('detects natural Vietnamese loose complaints as SMALLER', () => {
      const r1 = detectSizeFitExchangeIntent(
        'Áo blazer mình mua rộng vai quá, mặc như bơi trong áo, muốn lùi 1 size',
      );
      expect(r1.matched).toBe(true);
      expect(r1.fitDirection).toBe(SizeExchangeFitDirection.SMALLER);
      expect(r1.productKeyword).toBe('áo blazer');
      expect(r1.stepCount).toBe(1);

      const r2 = detectSizeFitExchangeIntent(
        'Quần tây bị tuột lưng, dài rộng quá, đổi size bé hơn giúp mình',
      );
      expect(r2.matched).toBe(true);
      expect(r2.fitDirection).toBe(SizeExchangeFitDirection.SMALLER);
      expect(r2.productKeyword).toBe('quần tây');

      const r3 = detectSizeFitExchangeIntent(
        'Quần short rộng eo quá, xuống 2 size nhé shop',
      );
      expect(r3.matched).toBe(true);
      expect(r3.fitDirection).toBe(SizeExchangeFitDirection.SMALLER);
      expect(r3.productKeyword).toBe('quần short');
      expect(r3.stepCount).toBe(2);
    });

    it('detects explicit target size, orderCode, measurements, and follow-up item selection with history inheritance', () => {
      const explicit = detectSizeFitExchangeIntent(
        'Đơn #ORD-2026-7788 quần tây đổi sang size 30, mình cao 1m68 nặng 58kg, eo 70 mông 95',
      );
      expect(explicit.matched).toBe(true);
      expect(explicit.fitDirection).toBe(SizeExchangeFitDirection.EXACT);
      expect(explicit.explicitTargetSize).toBe('30');
      expect(explicit.orderCode).toBe('ORD-2026-7788');
      expect(explicit.productKeyword).toBe('quần tây');
      expect(explicit.measurements).toEqual({
        heightCm: 168,
        weightKg: 58,
        waistCm: 70,
        hipCm: 95,
      });

      const alias2xl = detectSizeFitExchangeIntent('Áo khoác chật quá, đổi sang size 2XL');
      expect(alias2xl.matched).toBe(true);
      expect(alias2xl.fitDirection).toBe(SizeExchangeFitDirection.LARGER);
      expect(alias2xl.explicitTargetSize).toBe('XXL');

      const threeRound = extractSizeExchangeMeasurements('Số đo của mình 88-68-94');
      expect(threeRound).toEqual({ bustCm: 88, waistCm: 68, hipCm: 94 });

      const followUp = detectSizeFitExchangeIntent(
        'Mình muốn đổi size cho món Áo Sơ Mi Lụa Trắng - Size M (Đơn #ORD-2026-9001)',
        [
          {
            role: 'user',
            content: 'Đồ mới mua mặc hơi chật vai, muốn đổi size lớn hơn',
          },
        ],
      );
      expect(followUp.matched).toBe(true);
      expect(followUp.isFollowUpItemSelection).toBe(true);
      expect(followUp.orderCode).toBe('ORD-2026-9001');
      expect(followUp.productKeyword).toBe('Áo Sơ Mi Lụa Trắng');
      expect(followUp.fitDirection).toBe(SizeExchangeFitDirection.LARGER);

      // Exact Storefront SizeExchangeChatCard `buildItemSelectionChatPrompt` output (with & without color)
      const uiCardPromptLarger = detectSizeFitExchangeIntent(
        'Tôi muốn đổi size cho sản phẩm "Áo Sơ Mi Lụa" màu Kem Ngà (đã mua Size M) trong đơn #ORD-2026-001 vì mặc bị chật (muốn đổi lên size lớn hơn).',
      );
      expect(uiCardPromptLarger.matched).toBe(true);
      expect(uiCardPromptLarger.isFollowUpItemSelection).toBe(true);
      expect(uiCardPromptLarger.orderCode).toBe('ORD-2026-001');
      expect(uiCardPromptLarger.productKeyword).toBe('Áo Sơ Mi Lụa màu Kem Ngà');
      expect(uiCardPromptLarger.fitDirection).toBe(SizeExchangeFitDirection.LARGER);

      const uiCardPromptNoColor = detectSizeFitExchangeIntent(
        'Tôi muốn đổi size cho sản phẩm "Áo Sơ Mi Lụa" (đã mua Size M) trong đơn #ORD-2026-001 vì mặc bị rộng (muốn đổi xuống size nhỏ hơn).',
      );
      expect(uiCardPromptNoColor.matched).toBe(true);
      expect(uiCardPromptNoColor.isFollowUpItemSelection).toBe(true);
      expect(uiCardPromptNoColor.orderCode).toBe('ORD-2026-001');
      expect(uiCardPromptNoColor.productKeyword).toBe('Áo Sơ Mi Lụa');
      expect(uiCardPromptNoColor.fitDirection).toBe(SizeExchangeFitDirection.SMALLER);

      const uiCardPromptNoDirection = detectSizeFitExchangeIntent(
        'Tôi muốn đổi size cho sản phẩm "Áo Sơ Mi Lụa" màu Kem Ngà (đã mua Size M) trong đơn #ORD-2026-001.',
        [{ role: 'user', content: 'Áo mình mới mua hơi chật vai' }],
      );
      expect(uiCardPromptNoDirection.matched).toBe(true);
      expect(uiCardPromptNoDirection.productKeyword).toBe('Áo Sơ Mi Lụa màu Kem Ngà');
      expect(uiCardPromptNoDirection.orderCode).toBe('ORD-2026-001');
      expect(uiCardPromptNoDirection.fitDirection).toBe(SizeExchangeFitDirection.LARGER);

      // Exact Storefront `buildSizeExchangeAuthPendingIntent` output after post-login resume
      const uiAuthPendingPrompt = detectSizeFitExchangeIntent(
        'Tôi muốn xác nhận đổi size sản phẩm "Áo Sơ Mi Lụa" đơn #ORD-2026-001 sang Size L.',
      );
      expect(uiAuthPendingPrompt.matched).toBe(true);
      expect(uiAuthPendingPrompt.productKeyword).toBe('Áo Sơ Mi Lụa');
      expect(uiAuthPendingPrompt.orderCode).toBe('ORD-2026-001');
      expect(uiAuthPendingPrompt.explicitTargetSize).toBe('L');
      expect(uiAuthPendingPrompt.fitDirection).toBe(SizeExchangeFitDirection.EXACT);
    });

    it('strictly separates defect/torn reports, abstract policy FAQs, and pre-purchase sizing from SIZE_FIT_EXCHANGE', () => {
      const defect1 = detectSizeFitExchangeIntent(
        'Áo sơ mi giao tới bị rách vai và lỗi đường may, muốn đổi trả',
      );
      expect(defect1.isDefectReport).toBe(true);
      expect(defect1.matched).toBe(false);

      const defect2 = detectSizeFitExchangeIntent(
        'Quần bị hỏng khóa và dính ố bẩn, shop hỗ trợ đổi hàng nhé',
      );
      expect(defect2.isDefectReport).toBe(true);
      expect(defect2.matched).toBe(false);

      // Negated defect mention on a pure fit complaint MUST still match SIZE_FIT_EXCHANGE
      const negatedDefect = detectSizeFitExchangeIntent(
        'Áo không bị rách hay lỗi gì đâu, chỉ mặc hơi chật vai thôi muốn đổi size lớn hơn',
      );
      expect(negatedDefect.isDefectReport).toBe(false);
      expect(negatedDefect.matched).toBe(true);
      expect(negatedDefect.fitDirection).toBe(SizeExchangeFitDirection.LARGER);

      const abstractFaq = detectSizeFitExchangeIntent(
        'Chính sách đổi size của TryVibe quy định bao nhiêu ngày?',
      );
      expect(abstractFaq.matched).toBe(false);

      const prePurchase = detectSizeFitExchangeIntent(
        'Mình cao 1m65 nặng 55kg mặc áo sơ mi size gì vừa không bị chật?',
      );
      expect(prePurchase.matched).toBe(false);
    });

    it('builds grounded, brand-safe Vietnamese replies for all 8 resolution statuses without defect photo demands or tech leaks', () => {
      const statuses: SizeExchangeCandidateCard[] = [
        makeCard({ resolutionStatus: SizeExchangeResolutionStatus.READY_TO_EXCHANGE }),
        makeCard({
          resolutionStatus: SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION,
          selectableItems: [
            {
              orderCode: 'ORD-2026-9001',
              orderItemId: 'oi_1',
              productId: 'p1',
              productName: 'Áo Sơ Mi Lụa Trắng',
              colorName: 'Trắng Ngà',
              currentSize: 'M',
            },
            {
              orderCode: 'ORD-2026-9001',
              orderItemId: 'oi_2',
              productId: 'p2',
              productName: 'Quần Tây Ống Suông',
              colorName: 'Đen',
              currentSize: 'M',
            },
          ],
        }),
        makeCard({
          resolutionStatus: SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK,
          availableQty: 0,
          sameColorInStock: false,
          alternativeColorsInStock: [
            {
              colorName: 'Xanh Navy',
              skuId: 'sku_navy_l',
              skuCode: 'TV-SOMI-NAVY-L',
              sizeCode: 'L',
              availableQty: 4,
              priceDifferenceVnd: 0,
            },
          ],
        }),
        makeCard({
          resolutionStatus: SizeExchangeResolutionStatus.FREESIZE_OR_BOUNDARY,
          isFreeSize: true,
          currentSize: 'FREESIZE',
          targetSize: null,
          availableQty: 0,
          sameColorInStock: false,
        }),
        makeCard({
          resolutionStatus: SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW,
          daysSinceDelivery: 12,
          remainingReturnDays: -5,
          exchangeWindowDays: 7,
          availableQty: 0,
          sameColorInStock: false,
        }),
        makeCard({
          resolutionStatus: SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA,
          existingRmaCode: 'RMA-2026-777',
          existingRmaStatus: 'PENDING_APPROVAL',
        }),
        makeCard({
          resolutionStatus: SizeExchangeResolutionStatus.ORDER_NOT_DELIVERED,
          daysSinceDelivery: null,
          remainingReturnDays: null,
        }),
        makeCard({
          resolutionStatus: SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS,
          orderCode: null,
          productName: null,
        }),
      ];

      for (const card of statuses) {
        const evalObj: EvaluateSizeExchangeResponse = {
          resolutionStatus: card.resolutionStatus,
          card,
          reasonCode: card.resolutionStatus,
          summaryVi: 'test',
        };
        const reply = buildSizeExchangeReplyVi(evalObj);
        expect(reply.length).toBeGreaterThan(40);
        expect(reply).not.toMatch(FORBIDDEN_CUSTOMER_LEAK_RE);
        expect(reply).not.toMatch(DEFECT_PHOTO_DEMAND_RE);
      }

      const guestReply = buildGuestSizeExchangeReplyVi();
      expect(guestReply).toMatch(/đăng nhập/i);
      expect(guestReply).toMatch(/ORD-/i);
      expect(guestReply).toMatch(/BL-/i);
      expect(guestReply).not.toMatch(FORBIDDEN_CUSTOMER_LEAK_RE);
      expect(guestReply).not.toMatch(DEFECT_PHOTO_DEMAND_RE);
    });
  });

  // ===========================================================================
  // 2. Infrastructure & RAG Seeding Invariants (DoD 5)
  // ===========================================================================
  describe('DoD 5: Architecture Invariants & RULE_SIZE_EXCHANGE_POLICY Auto-Seed + Snapshot', () => {
    it('enforces transactionalDbConnections === 0, auto-seeds RULE_SIZE_EXCHANGE_POLICY, and includes it in snapshot backup', async () => {
      const readyRes = await fetch(`${baseUrl}/ready`);
      expect(readyRes.status).toBe(200);
      const readyJson = (await readyRes.json()) as {
        status?: string;
        ready?: boolean;
        transactionalDbConnections: number;
        ragDocumentsCount: number;
        atomicRuleCards: string[];
      };
      expect(readyJson.ready ?? readyJson.status === 'ready').toBe(true);
      expect(readyJson.transactionalDbConnections).toBe(0);
      expect(readyJson.ragDocumentsCount).toBeGreaterThanOrEqual(22);
      expect(readyJson.atomicRuleCards).toContain(SIZE_EXCHANGE_RAG_RULE_CARD_ID);

      // Verify RULE_SIZE_EXCHANGE_POLICY exists in rag_documents & snapshot JSON
      const ruleDoc = await app.ragService.getDocument(SIZE_EXCHANGE_RAG_RULE_CARD_ID);
      expect(ruleDoc).not.toBeNull();
      expect(ruleDoc?.isActive).toBe(true);
      expect(ruleDoc?.domain).toBe('policy');
      expect(ruleDoc?.content).not.toMatch(FORBIDDEN_CUSTOMER_LEAK_RE);

      expect(existsSync(snapshotPath)).toBe(true);
      const snapRaw = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
        documents: Array<{ id: string }>;
      };
      expect(
        snapRaw.documents.some((d) => d.id === SIZE_EXCHANGE_RAG_RULE_CARD_ID),
      ).toBe(true);

      // Verify evaluate_customer_size_exchange is registered as CUSTOMER READ_ONLY in toolRegistry
      const toolDef = app.harness.toolRegistry.get(McpToolName.EVALUATE_CUSTOMER_SIZE_EXCHANGE);
      expect(toolDef).toBeDefined();
      expect(toolDef?.scope).toBe('CUSTOMER');
      expect(toolDef?.classification).toBe('READ_ONLY');
    });
  });

  // ===========================================================================
  // 3. End-to-End Storefront Chat Scenarios (DoD 1, 2, 3, 4, 5)
  // ===========================================================================
  describe('DoD 1–5: Storefront Chat Session Flow, Action Cards, Admin Context & Whisper', () => {
    async function createStorefrontSession(
      userId: string | null,
      guestSessionId: string | null = null,
    ): Promise<ChatSessionDTO> {
      const created = await reqJson<{ session: ChatSessionDTO }>(
        'POST',
        '/internal/chatbot/storefront/sessions',
        {
          body: {
            ...(userId ? { userId } : {}),
            ...(guestSessionId ? { guestSessionId } : {}),
            title: 'Phiên đổi size test',
          },
          headers: userId ? { 'x-actor-id': userId } : { 'x-guest-session-id': guestSessionId ?? 'guest-szex' },
        },
      );
      expect(created.status).toBe(201);
      return created.json.data!.session;
    }

    it('DoD 1 & 2: Authenticated customer tight-fit complaint calls BFF via Caller JWT Pass-Through, attaches SIZE_EXCHANGE_CARD, cites RULE_SIZE_EXCHANGE_POLICY, strips Layer-5 costs, and stays ACTIVE (aiMuted=false)', async () => {
      const customerUserId = 'cust_szex_001';
      const customerJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJjdXN0X3N6ZXhfMDAxIiwicm9sZXMiOlsiQ1VTVE9NRVIiXX0.mockSig';
      const session = await createStorefrontSession(customerUserId);

      // Inject deliberate Layer-5 cost fields in mock BFF payload to verify strict redaction!
      nextEvaluateHandler = () => ({
        status: 200,
        payload: {
          success: true,
          data: {
            resolutionStatus: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
            card: {
              ...makeCard({
                resolutionStatus: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
              }),
              cost_price_vnd: 420_000,
              weighted_avg_cost_vnd: 415_000,
            },
            reasonCode: 'READY_TO_EXCHANGE',
            summaryVi: 'Sẵn sàng đổi Size M sang Size L.',
            costPriceVnd: 420_000,
          },
        },
      });

      const sendRes = await reqJson<{
        session: ChatSessionDTO;
        assistantMessage: ChatMessageDTO;
        escalated: boolean;
        aiMuted: boolean;
      }>('POST', `/internal/chatbot/storefront/sessions/${session.id}/messages`, {
        headers: {
          Authorization: `Bearer ${customerJwt}`,
          'x-actor-id': customerUserId,
          'x-caller-roles': Role.CUSTOMER,
        },
        body: {
          message: 'Áo sơ mi mình mới mua mặc hơi chật vai, muốn đổi size lớn hơn',
        },
      });

      expect(sendRes.status).toBe(200);
      const data = sendRes.json.data!;

      // Caller JWT Pass-Through strictly verified
      const bffEvalCall = recordedBffCalls.find((c) =>
        c.url.includes('/bff/v1/storefront/chat/evaluate-size-exchange'),
      );
      expect(bffEvalCall).toBeDefined();
      expect(bffEvalCall?.authorization).toBe(`Bearer ${customerJwt}`);
      expect(bffEvalCall?.body?.fitDirection).toBe(SizeExchangeFitDirection.LARGER);
      expect(bffEvalCall?.body?.productKeyword).toBe('áo sơ mi');
      expect(bffEvalCall?.body?.sessionId).toBe(session.id);

      // Session stays ACTIVE & aiMuted === false (NO premature escalation!)
      expect(data.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(data.session.aiMuted).toBe(false);
      expect(data.aiMuted).toBe(false);
      expect(data.escalated).toBe(false);

      // SIZE_EXCHANGE_CARD persisted in actionCards & zero Layer-5 cost fields
      expect(data.assistantMessage.actionCards.length).toBe(1);
      const card = data.assistantMessage.actionCards[0] as Record<string, unknown>;
      expect(card.type).toBe('SIZE_EXCHANGE_CARD');
      expect(card.resolutionStatus).toBe(SizeExchangeResolutionStatus.READY_TO_EXCHANGE);
      expect(card.currentSize).toBe('M');
      expect(card.targetSize).toBe('L');
      expect(card.availableQty).toBe(6);
      expect(JSON.stringify(data)).not.toMatch(/cost_price_vnd|weighted_avg_cost_vnd|costPriceVnd/i);

      // RAG hit on RULE_SIZE_EXCHANGE_POLICY
      expect(
        data.assistantMessage.ragCitations.some(
          (c) => c.sourceId === SIZE_EXCHANGE_RAG_RULE_CARD_ID,
        ),
      ).toBe(true);

      // Grounded natural Vietnamese copy, intact tags reminder, ZERO defect photo demand, ZERO tech leak
      const replyText = data.assistantMessage.contentRedacted;
      expect(replyText).toContain('ORD-2026-9001');
      expect(replyText).toContain('Size M');
      expect(replyText).toContain('Size L');
      expect(replyText).toMatch(/tem mác/i);
      expect(replyText).not.toMatch(DEFECT_PHOTO_DEMAND_RE);
      expect(replyText).not.toMatch(FORBIDDEN_CUSTOMER_LEAK_RE);

      // Session immediately exposes sizeExchangeContext to Admin Portal (:3001)
      expect(data.session.sizeExchangeContext).toBeTruthy();
      expect(data.session.sizeExchangeContext?.orderCode).toBe('ORD-2026-9001');
      expect(data.session.sizeExchangeContext?.currentSize).toBe('M');
      expect(data.session.sizeExchangeContext?.targetSize).toBe('L');
      expect(data.session.sizeExchangeContext?.targetAvailableQty).toBe(6);
      // Lightweight sizeExchangeContext on ACTIVE session must NOT fake a handoverSummary card
      expect(data.session.handoverSummary).toBeNull();

      // Link submitted RMA via POST /internal/chatbot/sessions/:id/size-exchange-context
      const linkRes = await reqJson<{
        session: ChatSessionDTO;
        sizeExchangeContext: NonNullable<ChatSessionDTO['sizeExchangeContext']>;
      }>('POST', `/internal/chatbot/sessions/${session.id}/size-exchange-context`, {
        headers: { 'x-actor-id': customerUserId },
        body: {
          orderCode: 'ORD-2026-9001',
          resolutionStatus: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
          rmaCode: 'RMA-SZ-2026-001',
          rmaStatus: 'PENDING_APPROVAL',
        },
      });
      expect(linkRes.status).toBe(200);
      expect(linkRes.json.data?.sizeExchangeContext.rmaCode).toBe('RMA-SZ-2026-001');
      // Preserved previously persisted product/size/stock details on partial merge!
      expect(linkRes.json.data?.sizeExchangeContext.productName).toBe(
        'Áo Sơ Mi Lụa Trắng Cổ Điển',
      );
      expect(linkRes.json.data?.sizeExchangeContext.currentSize).toBe('M');
      expect(linkRes.json.data?.sizeExchangeContext.targetSize).toBe('L');

      // Verify GET /internal/chatbot/admin/sessions/:id surfaces sizeExchangeContext + persisted submittedRmaCode on card
      const adminDetailRes = await reqJson<ChatSessionDetailDTO>(
        'GET',
        `/internal/chatbot/admin/sessions/${session.id}`,
        {
          headers: {
            'x-actor-id': 'staff_order_01',
            'x-caller-roles': Role.ORDER_STAFF,
          },
        },
      );
      expect(adminDetailRes.status).toBe(200);
      const adminDetail = adminDetailRes.json.data!;
      expect(adminDetail.sizeExchangeContext?.rmaCode).toBe('RMA-SZ-2026-001');
      expect(adminDetail.session.sizeExchangeContext?.rmaCode).toBe('RMA-SZ-2026-001');
      const persistedAiMsg = adminDetail.messages.find((m) => m.senderType === 'AI_ASSISTANT');
      const persistedCard = persistedAiMsg?.actionCards[0] as Record<string, unknown>;
      expect(persistedCard?.submittedRmaCode).toBe('RMA-SZ-2026-001');

      // Verify @TryVibe AI Whisper Assist immediately sees order, M -> L, stock, RMA code & RULE_SIZE_EXCHANGE_POLICY
      const whisperRes = await reqJson<WhisperAiAssistResponse>(
        'POST',
        `/internal/chatbot/admin/sessions/${session.id}/whisper-ai`,
        {
          headers: {
            Authorization: 'Bearer staff-jwt-token',
            'x-actor-id': 'staff_order_01',
            'x-caller-roles': Role.ORDER_STAFF,
          },
          body: {
            promptText: '@TryVibe AI kiểm tra đổi size cho khách',
          },
        },
      );
      expect(whisperRes.status).toBe(200);
      const whisperMeta = whisperRes.json.data!.metadata;
      expect(whisperMeta.internalAnalysisVi).toContain('ORD-2026-9001');
      expect(whisperMeta.internalAnalysisVi).toContain('RMA-SZ-2026-001');
      expect(whisperMeta.internalAnalysisVi).toMatch(/Size M\s*→\s*Size L/);
      expect(
        whisperMeta.citations.some((c) => c.sourceId === SIZE_EXCHANGE_RAG_RULE_CARD_ID),
      ).toBe(true);
      expect(whisperMeta.suggestedCustomerReplyVi).not.toMatch(FORBIDDEN_CUSTOMER_LEAK_RE);
      expect(whisperMeta.internalAnalysisVi).not.toMatch(/\b(?:cost_price|weighted_avg_cost|wac|cogs)\b/i);
    });

    it('DoD 3: Handles multi-item picker (NEEDS_ITEM_SELECTION) -> follow-up item selection and TARGET_SIZE_OUT_OF_STOCK with alt color', async () => {
      const customerUserId = 'cust_szex_003';
      const customerJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJjdXN0X3N6ZXhfMDAzIiwicm9sZXMiOlsiQ1VTVE9NRVIiXX0.mockSig';
      const session = await createStorefrontSession(customerUserId);

      // Turn 1: Ambiguous multi-item order -> NEEDS_ITEM_SELECTION
      nextEvaluateHandler = () => ({
        status: 200,
        payload: {
          success: true,
          data: {
            resolutionStatus: SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION,
            card: makeCard({
              resolutionStatus: SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION,
              orderCode: null,
              productName: null,
              currentSize: null,
              targetSize: null,
              availableQty: 0,
              sameColorInStock: false,
              selectableItems: [
                {
                  orderCode: 'ORD-2026-9010',
                  orderItemId: 'oi_10',
                  productId: 'p10',
                  productName: 'Áo Sơ Mi Lụa Trắng',
                  colorName: 'Trắng Ngà',
                  currentSize: 'M',
                },
                {
                  orderCode: 'ORD-2026-9010',
                  orderItemId: 'oi_11',
                  productId: 'p11',
                  productName: 'Quần Tây Ống Suông',
                  colorName: 'Đen',
                  currentSize: 'M',
                },
              ],
            }),
            reasonCode: 'MULTIPLE_ELIGIBLE_ITEMS',
            summaryVi: 'Vui lòng chọn sản phẩm cần đổi size.',
          },
        },
      });

      const turn1 = await reqJson<{
        session: ChatSessionDTO;
        assistantMessage: ChatMessageDTO;
        escalated: boolean;
      }>('POST', `/internal/chatbot/storefront/sessions/${session.id}/messages`, {
        headers: {
          Authorization: `Bearer ${customerJwt}`,
          'x-actor-id': customerUserId,
          'x-caller-roles': Role.CUSTOMER,
        },
        body: { message: 'Đồ mới mua mặc hơi chật, muốn đổi size lớn hơn' },
      });

      expect(turn1.status).toBe(200);
      expect(turn1.json.data?.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(turn1.json.data?.session.aiMuted).toBe(false);
      expect(turn1.json.data?.escalated).toBe(false);
      const card1 = turn1.json.data?.assistantMessage.actionCards[0] as Record<string, unknown>;
      expect(card1.resolutionStatus).toBe(SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION);
      expect(Array.isArray(card1.selectableItems)).toBe(true);
      expect((card1.selectableItems as unknown[]).length).toBe(2);

      // Turn 2: Follow-up item selection -> TARGET_SIZE_OUT_OF_STOCK with alt color Xanh Navy in stock
      nextEvaluateHandler = () => ({
        status: 200,
        payload: {
          success: true,
          data: {
            resolutionStatus: SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK,
            card: makeCard({
              resolutionStatus: SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK,
              orderCode: 'ORD-2026-9010',
              availableQty: 0,
              sameColorInStock: false,
              alternativeSizesInStock: [],
              alternativeColorsInStock: [
                {
                  colorName: 'Xanh Navy',
                  skuId: 'sku_navy_l',
                  skuCode: 'TV-SOMI-NAVY-L',
                  sizeCode: 'L',
                  availableQty: 4,
                  priceDifferenceVnd: 0,
                },
              ],
            }),
            reasonCode: 'TARGET_SIZE_OUT_OF_STOCK',
            summaryVi: 'Size L màu Trắng Ngà hiện hết hàng.',
          },
        },
      });

      const turn2 = await reqJson<{
        session: ChatSessionDTO;
        assistantMessage: ChatMessageDTO;
        escalated: boolean;
      }>('POST', `/internal/chatbot/storefront/sessions/${session.id}/messages`, {
        headers: {
          Authorization: `Bearer ${customerJwt}`,
          'x-actor-id': customerUserId,
          'x-caller-roles': Role.CUSTOMER,
        },
        body: {
          message: 'Mình muốn đổi size cho món Áo Sơ Mi Lụa Trắng - Size M (Đơn #ORD-2026-9010)',
        },
      });

      expect(turn2.status).toBe(200);
      // Verify Turn 2 inherited fitDirection='LARGER' from Turn 1 history!
      const evalCalls = recordedBffCalls.filter((c) =>
        c.url.includes('/bff/v1/storefront/chat/evaluate-size-exchange'),
      );
      const lastEval = evalCalls[evalCalls.length - 1];
      expect(lastEval?.body?.orderCode).toBe('ORD-2026-9010');
      expect(lastEval?.body?.fitDirection).toBe(SizeExchangeFitDirection.LARGER);

      const reply2 = turn2.json.data!.assistantMessage.contentRedacted;
      expect(reply2).toMatch(/tạm hết hàng/i);
      expect(reply2).toContain('Xanh Navy');
      expect(reply2).not.toMatch(FORBIDDEN_CUSTOMER_LEAK_RE);
      expect(reply2).not.toMatch(DEFECT_PHOTO_DEMAND_RE);
      expect(turn2.json.data?.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(turn2.json.data?.session.aiMuted).toBe(false);
    });

    it('DoD 4: Truthfully enforces OUT_OF_EXCHANGE_WINDOW, handles Guest unauthenticated politely, and keeps defect reports on damage flow', async () => {
      const customerUserId = 'cust_szex_004';
      const customerJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJjdXN0X3N6ZXhfMDA0Iiwicm9sZXMiOlsiQ1VTVE9NRVIiXX0.mockSig';
      const session = await createStorefrontSession(customerUserId);

      // 1. Expired exchange window (12 days > 7 days)
      nextEvaluateHandler = () => ({
        status: 200,
        payload: {
          success: true,
          data: {
            resolutionStatus: SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW,
            card: makeCard({
              resolutionStatus: SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW,
              orderCode: 'ORD-2026-9020',
              daysSinceDelivery: 12,
              remainingReturnDays: -5,
              exchangeWindowDays: 7,
              availableQty: 0,
              sameColorInStock: false,
            }),
            reasonCode: 'OUT_OF_EXCHANGE_WINDOW',
            summaryVi: 'Đơn hàng đã quá hạn đổi size 5 ngày.',
          },
        },
      });

      const expiredRes = await reqJson<{
        session: ChatSessionDTO;
        assistantMessage: ChatMessageDTO;
        escalated: boolean;
      }>('POST', `/internal/chatbot/storefront/sessions/${session.id}/messages`, {
        headers: {
          Authorization: `Bearer ${customerJwt}`,
          'x-actor-id': customerUserId,
          'x-caller-roles': Role.CUSTOMER,
        },
        body: {
          message: 'Áo sơ mi đơn #ORD-2026-9020 mặc hơi chật, đổi size lớn hơn giúp mình',
        },
      });

      expect(expiredRes.status).toBe(200);
      const expiredReply = expiredRes.json.data!.assistantMessage.contentRedacted;
      expect(expiredReply).toMatch(/quá hạn đổi size/i);
      expect(expiredReply).toContain('12 ngày');
      expect(expiredReply).toContain('7 ngày');
      expect(expiredReply).not.toMatch(FORBIDDEN_CUSTOMER_LEAK_RE);
      expect(expiredRes.json.data?.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(expiredRes.json.data?.session.aiMuted).toBe(false);

      // 2. Guest unauthenticated user (no JWT) -> polite sign-in or #ORD-... / BL-..., NO defect photos, NO premature escalation
      const guestSession = await createStorefrontSession(null, 'guest_szex_001');
      const guestRes = await reqJson<{
        session: ChatSessionDTO;
        assistantMessage: ChatMessageDTO;
        escalated: boolean;
      }>('POST', `/internal/chatbot/storefront/sessions/${guestSession.id}/messages`, {
        headers: { 'x-guest-session-id': 'guest_szex_001' },
        body: {
          message: 'Quần jeans mình mới mua hơi rộng eo, muốn đổi size nhỏ hơn',
        },
      });
      expect(guestRes.status).toBe(200);
      const guestReply = guestRes.json.data!.assistantMessage.contentRedacted;
      expect(guestReply).toMatch(/đăng nhập/i);
      expect(guestReply).toMatch(/ORD-/i);
      expect(guestReply).toMatch(/BL-/i);
      expect(guestReply).not.toMatch(DEFECT_PHOTO_DEMAND_RE);
      expect(guestReply).not.toMatch(FORBIDDEN_CUSTOMER_LEAK_RE);
      expect(guestRes.json.data?.session.status).toBe(ChatSessionStatus.ACTIVE);
      expect(guestRes.json.data?.session.aiMuted).toBe(false);
      expect(guestRes.json.data?.escalated).toBe(false);

      // 3. Genuine defect report ("rách đường may và hỏng khóa") stays on damage flow (NO SIZE_EXCHANGE_CARD)
      const defectSession = await createStorefrontSession(customerUserId);
      const defectRes = await reqJson<{
        assistantMessage: ChatMessageDTO;
      }>('POST', `/internal/chatbot/storefront/sessions/${defectSession.id}/messages`, {
        headers: {
          Authorization: `Bearer ${customerJwt}`,
          'x-actor-id': customerUserId,
          'x-caller-roles': Role.CUSTOMER,
        },
        body: {
          message: 'Áo sơ mi giao tới bị rách đường may và hỏng khóa, muốn đổi trả',
        },
      });
      expect(defectRes.status).toBe(200);
      expect(
        defectRes.json.data?.assistantMessage.actionCards.some(
          (c) => c.type === 'SIZE_EXCHANGE_CARD',
        ),
      ).toBe(false);
    });
  });
});
