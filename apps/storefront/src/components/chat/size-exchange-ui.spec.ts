import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BRAND_IDENTITY,
  ChatSenderType,
  ChatSessionStatus,
  CopilotActionCardType,
  ErrorCode,
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  type QuickSizeExchangeSubmitResponse,
  type SizeExchangeCandidateCard,
} from '@atelier/contracts';
import {
  buildItemSelectionChatPrompt,
  buildSizeExchangeAuthPendingIntent,
  buildSizeExchangeHandoverRequest,
  formatRemainingExchangeDaysPillVi,
  formatSizeExchangePriceDiffVi,
  resolveInitialExchangeTarget,
  resolveSizeExchangeBoundaryLabelVi,
  resolveUnifiedRmaProgressStatusVi,
} from './SizeExchangeChatCard';
import {
  extractSendMessageResult,
  extractSessionDetail,
  extractSizeExchangeCards,
  interpretQuickSizeExchangeResponse,
  normalizeChatMessage,
  normalizeSizeExchangeCandidateCard,
  sanitizeCustomerFacingCopy,
  submitQuickSizeExchange,
  subscribeBackInStockFromChat,
  upsertChatMessage,
} from './storefront-chat-api';

const REPO_ROOT = path.resolve(process.cwd(), '..', '..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function makeReadyCard(
  overrides?: Partial<SizeExchangeCandidateCard>,
): SizeExchangeCandidateCard {
  return {
    type: 'SIZE_EXCHANGE_CARD',
    resolutionStatus: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
    orderId: 'ord-1',
    orderCode: 'ORD-2026-9901',
    orderItemId: 'oi-1',
    productId: 'spu-1',
    productName: 'Áo Blazer Lụa Kem Phom Suông',
    productSlug: 'ao-blazer-lua-kem-phom-suong',
    productImageUrl: '/images/blazer-kem.webp',
    colorName: 'Kem Ngà',
    currentSkuId: 'sku-m',
    currentSkuCode: 'BLZ-KEM-M',
    currentSize: 'M',
    targetSize: 'L',
    targetSkuId: 'sku-l',
    targetSkuCode: 'BLZ-KEM-L',
    availableQty: 5,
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
        skuId: 'sku-xl',
        skuCode: 'BLZ-KEM-XL',
        sizeCode: 'XL',
        availableQty: 2,
        priceDifferenceVnd: 0,
      },
    ],
    alternativeColorsInStock: [],
    policySummaryVi: 'Đơn hàng đủ điều kiện đổi size trong vòng 7 ngày.',
    submittedRmaCode: null,
    submittedRmaStatus: null,
    ...overrides,
  };
}

describe('1. storefront-chat-api — SIZE_EXCHANGE_CARD actionCards & session context', () => {
  it('preserves actionCards and extracts typed sizeExchangeCards (direct + payload envelope + snake_case) without duplicating product carousel', () => {
    const emptyMap = new Map();
    const msg = normalizeChatMessage(
      {
        id: 'msg-szex-1',
        session_id: 'sess-szex-1',
        sender_type: ChatSenderType.AI_ASSISTANT,
        content_redacted:
          'Size L màu Kem Ngà hiện còn 5 sản phẩm. Quý khách có thể bấm gửi yêu cầu đổi size ngay bên dưới nhé.',
        action_cards_jsonb: [
          {
            type: CopilotActionCardType.SIZE_EXCHANGE_CARD,
            payload: {
              resolution_status: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
              order_code: 'ORD-2026-9901',
              order_item_id: 'oi-1',
              product_id: 'spu-1',
              product_name: 'Áo Blazer Lụa Kem Phom Suông',
              color_name: 'Kem Ngà',
              current_size: 'M',
              target_size: 'L',
              target_sku_id: 'sku-l',
              target_sku_code: 'BLZ-KEM-L',
              available_qty: 5,
              same_color_in_stock: true,
              remaining_return_days: 4,
              days_since_delivery: 3,
              exchange_window_days: 7,
              fit_direction: SizeExchangeFitDirection.LARGER,
              alternative_sizes_in_stock: [
                {
                  sku_id: 'sku-xl',
                  sku_code: 'BLZ-KEM-XL',
                  size_code: 'XL',
                  available_qty: 2,
                },
              ],
            },
          },
        ],
        created_at: '2026-12-20T10:00:00.000Z',
      },
      emptyMap,
      emptyMap,
    );

    assert.ok(msg);
    assert.equal(msg.actionCards?.length, 1);
    assert.equal(msg.sizeExchangeCards?.length, 1);
    assert.equal(msg.recommendedProducts, undefined);
    const card = msg.sizeExchangeCards![0];
    assert.equal(card.type, 'SIZE_EXCHANGE_CARD');
    assert.equal(
      card.resolutionStatus,
      SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
    );
    assert.equal(card.orderCode, 'ORD-2026-9901');
    assert.equal(card.currentSize, 'M');
    assert.equal(card.targetSize, 'L');
    assert.equal(card.availableQty, 5);
    assert.equal(card.alternativeSizesInStock.length, 1);
    assert.equal(card.alternativeSizesInStock[0].sizeCode, 'XL');
  });

  it('preserves actionCards & sizeExchangeCards in extractSendMessageResult, extractSessionDetail, and upsertChatMessage', () => {
    const emptyMap = new Map();
    const readyCard = makeReadyCard();

    const sendRes = extractSendMessageResult(
      {
        reply: 'Đã kiểm tra tồn kho Size L còn hàng.',
        actionCards: [readyCard],
        sizeExchangeContext: {
          orderCode: 'ORD-2026-9901',
          productName: 'Áo Blazer Lụa Kem Phom Suông',
          currentSize: 'M',
          targetSize: 'L',
          targetAvailableQty: 5,
          resolutionStatus: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
          updatedAt: '2026-12-20T10:00:00.000Z',
        },
        session: {
          id: 'sess-szex-2',
          sessionCode: 'CS-9901',
          channel: 'STOREFRONT',
          status: 'ACTIVE',
          createdAt: '2026-12-20T09:59:00.000Z',
          updatedAt: '2026-12-20T10:00:00.000Z',
        },
      },
      emptyMap,
      emptyMap,
    );

    assert.equal(sendRes.assistantMessage?.sizeExchangeCards?.length, 1);
    assert.equal(sendRes.sizeExchangeContext?.targetSize, 'L');
    assert.equal(sendRes.session?.sizeExchangeContext?.orderCode, 'ORD-2026-9901');

    // Reconcile same message ID without losing actionCards when incoming update omits them
    const merged = upsertChatMessage([sendRes.assistantMessage!], {
      ...sendRes.assistantMessage!,
      actionCards: undefined,
      sizeExchangeCards: undefined,
    });
    assert.equal(merged.length, 1);
    assert.equal(merged[0].sizeExchangeCards?.length, 1);

    const detail = extractSessionDetail(
      {
        session: {
          id: 'sess-szex-2',
          sessionCode: 'CS-9901',
          channel: 'STOREFRONT',
          status: 'ACTIVE',
          size_exchange_context: {
            order_code: 'ORD-2026-9901',
            current_size: 'M',
            target_size: 'L',
            target_available_qty: 5,
            resolution_status: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
            rma_code: 'RMA-2026-0042',
            updated_at: '2026-12-20T10:05:00.000Z',
          },
          createdAt: '2026-12-20T09:59:00.000Z',
          updatedAt: '2026-12-20T10:05:00.000Z',
        },
        messages: [
          {
            id: 'msg-1',
            senderType: ChatSenderType.AI_ASSISTANT,
            contentRedacted: 'Thẻ đổi size',
            actionCards: [readyCard],
            createdAt: '2026-12-20T10:00:00.000Z',
          },
        ],
      },
      emptyMap,
      emptyMap,
    );
    assert.equal(detail.sizeExchangeContext?.rmaCode, 'RMA-2026-0042');
    assert.equal(detail.messages[0]?.sizeExchangeCards?.length, 1);
    assert.equal(
      extractSizeExchangeCards(detail.messages[0]?.actionCards).length,
      1,
    );
    assert.equal(
      normalizeSizeExchangeCandidateCard({ type: 'PRODUCT_RECOMMENDATION' }),
      null,
    );
  });
});

describe('2. submitQuickSizeExchange & subscribeBackInStockFromChat BFF client wrappers', () => {
  it('interprets 401 AUTH_REQUIRED_FOR_SERVICE, 409 Conflict, and 200 OK cleanly with Vietnamese copy and zero tech jargon', () => {
    const authRes = interpretQuickSizeExchangeResponse({
      ok: false,
      status: 401,
      data: null,
      error: {
        code: 'AUTH_REQUIRED_FOR_SERVICE' as ErrorCode,
        message: 'Unauthorized',
      },
      headers: null,
    });
    assert.equal(authRes.authRequired, true);
    assert.equal(authRes.conflict, false);
    assert.ok(authRes.friendlyErrorVi?.includes(BRAND_IDENTITY.fullName));

    const conflictWithJargon = interpretQuickSizeExchangeResponse({
      ok: false,
      status: 409,
      data: null,
      error: {
        code: ErrorCode.CONFLICT,
        message: 'Duplicate RMA_REQUEST in PostgreSQL',
      },
      headers: null,
    });
    assert.equal(conflictWithJargon.conflict, true);
    assert.equal(conflictWithJargon.authRequired, false);
    assert.equal(
      /RMA_REQUEST|PostgreSQL/i.test(conflictWithJargon.friendlyErrorVi ?? ''),
      false,
    );
    assert.ok(
      conflictWithJargon.friendlyErrorVi?.includes('Chi tiết đơn hàng'),
    );

    const conflictCleanVi = interpretQuickSizeExchangeResponse({
      ok: false,
      status: 409,
      data: null,
      error: {
        code: ErrorCode.CONFLICT,
        message: 'Đơn hàng #ORD-2026-9901 đã có yêu cầu đổi size đang xử lý.',
      },
      headers: null,
    });
    assert.equal(conflictCleanVi.conflict, true);
    assert.equal(
      conflictCleanVi.friendlyErrorVi,
      'Đơn hàng #ORD-2026-9901 đã có yêu cầu đổi size đang xử lý.',
    );

    const okPayload: QuickSizeExchangeSubmitResponse = {
      rmaId: 'rma-1',
      rmaCode: 'RMA-2026-0099',
      rmaType: 'SIZE_EXCHANGE',
      status: 'REQUESTED',
      orderCode: 'ORD-2026-9901',
      fromSize: 'M',
      targetSize: 'L',
      targetSkuId: 'sku-l',
      createdAt: '2026-12-20T10:02:00.000Z',
      detailHref: '/don-hang/ORD-2026-9901',
      summaryVi: 'Đã tạo yêu cầu đổi sang Size L.',
    };
    const okRes = interpretQuickSizeExchangeResponse({
      ok: true,
      status: 200,
      data: okPayload,
      error: null,
      headers: null,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.authRequired, false);
    assert.equal(okRes.conflict, false);
    assert.equal(okRes.data?.rmaCode, 'RMA-2026-0099');
  });

  it('posts submitQuickSizeExchange to /bff/v1/storefront/chat/submit-size-exchange and subscribeBackInStockFromChat to /bff/v1/storefront/alerts/back-in-stock', async () => {
    const originalFetch = globalThis.fetch;
    const recordedCalls: Array<{ url: string; method: string; body: unknown }> =
      [];

    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = typeof input === 'string' ? input : input.toString();
      const parsedBody =
        typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      recordedCalls.push({
        url,
        method: init?.method ?? 'GET',
        body: parsedBody,
      });

      if (url.includes('/bff/v1/storefront/chat/submit-size-exchange')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              rmaId: 'rma-99',
              rmaCode: 'RMA-2026-0199',
              rmaType: 'SIZE_EXCHANGE',
              status: 'REQUESTED',
              orderCode: 'ORD-2026-9901',
              fromSize: 'M',
              targetSize: 'L',
              targetSkuId: 'sku-l',
              createdAt: '2026-12-20T10:10:00.000Z',
              detailHref: '/don-hang/ORD-2026-9901',
              summaryVi: 'Đã tạo yêu cầu đổi size thành công.',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/bff/v1/storefront/alerts/back-in-stock')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              subscribed: true,
              message: 'Đã đăng ký nhận thông báo cho Size L!',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    try {
      const submitRes = await submitQuickSizeExchange({
        orderCode: 'ord-2026-9901',
        orderItemId: 'oi-1',
        targetSkuId: 'sku-l',
        targetSize: 'l',
        sessionId: 'sess-1',
      });
      assert.equal(submitRes.ok, true);
      assert.equal(submitRes.data?.rmaCode, 'RMA-2026-0199');
      assert.ok(
        recordedCalls[0]?.url.endsWith(
          '/bff/v1/storefront/chat/submit-size-exchange',
        ),
      );
      assert.deepEqual(recordedCalls[0]?.body, {
        orderCode: 'ORD-2026-9901',
        orderItemId: 'oi-1',
        targetSkuId: 'sku-l',
        targetSize: 'L',
        qty: 1,
        sessionId: 'sess-1',
      });

      // Guest without email returns needsEmail=true before hitting network
      const guestMissingEmail = await subscribeBackInStockFromChat({
        skuId: 'sku-l',
        sizeCode: 'L',
      });
      assert.equal(guestMissingEmail.ok, false);
      assert.equal(guestMissingEmail.needsEmail, true);
      assert.equal(recordedCalls.length, 1);

      // With email calls exact Storefront BFF back-in-stock route
      const bisRes = await subscribeBackInStockFromChat({
        skuId: 'sku-l',
        productId: 'spu-1',
        skuCode: 'BLZ-KEM-L',
        sizeCode: 'l',
        email: 'KhachHang@TryVibe.VN',
      });
      assert.equal(bisRes.ok, true);
      assert.equal(bisRes.needsEmail, false);
      assert.equal(
        bisRes.friendlyMessageVi,
        'Đã đăng ký nhận thông báo cho Size L!',
      );
      assert.ok(
        recordedCalls[1]?.url.endsWith(
          '/bff/v1/storefront/alerts/back-in-stock',
        ),
      );
      assert.deepEqual(recordedCalls[1]?.body, {
        skuId: 'sku-l',
        productId: 'spu-1',
        skuCode: 'BLZ-KEM-L',
        sizeCode: 'L',
        email: 'khachhang@tryvibe.vn',
        sourceChannel: 'CHATBOT_SIZE_EXCHANGE',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('3. SizeExchangeChatCard pure UI helpers (States 1, 2, 3 & Read-only)', () => {
  it('builds crisp Vietnamese selection prompt, auth PendingServiceIntent, and handover request', () => {
    const prompt = buildItemSelectionChatPrompt(
      {
        orderCode: 'ORD-2026-7711',
        orderItemId: 'oi-77',
        productId: 'spu-77',
        productName: 'Đầm Midi Lụa Satin',
        colorName: 'Đen Tuyền',
        currentSize: 'M',
      },
      SizeExchangeFitDirection.LARGER,
    );
    assert.ok(prompt.includes('Đầm Midi Lụa Satin'));
    assert.ok(prompt.includes('màu Đen Tuyền'));
    assert.ok(prompt.includes('Size M'));
    assert.ok(prompt.includes('#ORD-2026-7711'));
    assert.ok(prompt.includes('chật'));

    const intent = buildSizeExchangeAuthPendingIntent(
      { orderCode: 'ORD-2026-9901', productName: 'Áo Blazer Lụa Kem' },
      'L',
      '/don-hang/ORD-2026-9901',
    );
    assert.equal(intent.type, 'OPEN_STYLIST_CHAT');
    assert.equal(intent.returnPath, '/don-hang/ORD-2026-9901');
    assert.ok(intent.initialPrompt?.includes('Size L'));

    const oosCard = makeReadyCard({
      resolutionStatus: SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK,
      availableQty: 0,
      sameColorInStock: false,
    });
    assert.equal(resolveInitialExchangeTarget(oosCard), null);
    assert.ok(resolveInitialExchangeTarget(makeReadyCard())?.skuId === 'sku-l');

    const handoverReq = buildSizeExchangeHandoverRequest(oosCard);
    assert.equal(handoverReq.orderCode, 'ORD-2026-9901');
    assert.ok(handoverReq.note.includes('tạm hết hàng'));
  });

  it('formats remaining return days, price difference, boundary labels, and scrubs banned tech jargon', () => {
    assert.deepEqual(formatRemainingExchangeDaysPillVi(5, 7), {
      label: 'Còn 5 ngày đổi size',
      tone: 'ok',
    });
    assert.deepEqual(formatRemainingExchangeDaysPillVi(1, 7), {
      label: 'Còn 1 ngày đổi size',
      tone: 'urgent',
    });
    assert.deepEqual(formatRemainingExchangeDaysPillVi(-2, 7), {
      label: 'Quá hạn 2 ngày',
      tone: 'expired',
    });
    // Clamped remainingReturnDays === 0 when daysSinceDelivery > exchangeWindowDays MUST show expired, NOT "Hạn cuối hôm nay"
    assert.deepEqual(formatRemainingExchangeDaysPillVi(0, 7, 10), {
      label: 'Quá hạn 3 ngày',
      tone: 'expired',
    });
    assert.deepEqual(
      formatRemainingExchangeDaysPillVi(
        0,
        7,
        null,
        SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW,
      ),
      {
        label: 'Đã quá hạn đổi size',
        tone: 'expired',
      },
    );
    // Genuine last day (daysSinceDelivery === exchangeWindowDays) still shows "Hạn cuối hôm nay"
    assert.deepEqual(
      formatRemainingExchangeDaysPillVi(
        0,
        7,
        7,
        SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
      ),
      {
        label: 'Hạn cuối hôm nay',
        tone: 'urgent',
      },
    );
    assert.equal(formatSizeExchangePriceDiffVi(0), null);
    assert.ok(formatSizeExchangePriceDiffVi(100_000)?.startsWith('Chênh lệch +'));
    assert.ok(
      formatSizeExchangePriceDiffVi(-50_000)?.startsWith('Hoàn chênh lệch '),
    );

    assert.ok(
      resolveSizeExchangeBoundaryLabelVi({
        isFreeSize: true,
        boundaryReached: true,
        boundaryDirection: null,
        currentSize: 'FREESIZE',
      }).includes('Freesize'),
    );
    assert.ok(
      resolveSizeExchangeBoundaryLabelVi({
        isFreeSize: false,
        boundaryReached: true,
        boundaryDirection: 'MAX',
        currentSize: 'XL',
      }).includes('lớn nhất'),
    );
    assert.ok(
      resolveSizeExchangeBoundaryLabelVi({
        isFreeSize: false,
        boundaryReached: true,
        boundaryDirection: 'MIN',
        currentSize: 'XS',
      }).includes('nhỏ nhất'),
    );

    assert.equal(
      sanitizeCustomerFacingCopy('NO_GROUNDED_EVIDENCE via qwen/Ollama', 'An toàn'),
      'An toàn',
    );
  });
});

describe('4. Stage 4 Storefront UI static guardrails (verify:ui, pagination, branding, zero tech jargon)', () => {
  it('enforces zero Math.random(), zero fast setInterval, zero banned jargon, and complete state coverage in SizeExchangeChatCard & StorefrontChatDrawer', () => {
    const cardSrc = readRepoFile(
      'apps/storefront/src/components/chat/SizeExchangeChatCard.tsx',
    );
    const drawerSrc = readRepoFile(
      'apps/storefront/src/components/chat/StorefrontChatDrawer.tsx',
    );

    assert.equal(cardSrc.includes('Math.random('), false);
    assert.equal(cardSrc.includes('setInterval('), false);
    assert.equal(cardSrc.includes('TryVibe Atelier'), false);
    assert.equal(cardSrc.includes(['cost', 'PriceVnd'].join('')), false);

    // Zero leaked internal tech/model jargon in customer-facing component
    const bannedJargon = [
      /\bqwen\b/i,
      /\bOllama\b/i,
      /\bHNSW\b/i,
      /\bRMA_REQUEST\b/,
      /\bNO_GROUNDED_EVIDENCE\b/,
      /\bPostgreSQL\b/i,
    ];
    for (const pattern of bannedJargon) {
      assert.equal(
        pattern.test(cardSrc),
        false,
        `SizeExchangeChatCard.tsx must not contain ${pattern}`,
      );
    }

    // Minimalist Retail palette + pagination + tabular-nums + all 3 interactive & read-only states
    assert.ok(cardSrc.includes('#FFFFFF'));
    assert.ok(cardSrc.includes('#111111'));
    assert.ok(cardSrc.includes('#E5E5E3'));
    assert.ok(cardSrc.includes('tabular-nums'));
    assert.ok(cardSrc.includes('usePagination'));
    assert.ok(cardSrc.includes('PaginationBar'));
    assert.ok(cardSrc.includes('/don-hang/'));
    assert.ok(cardSrc.includes('SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION'));
    assert.ok(cardSrc.includes('SizeExchangeResolutionStatus.READY_TO_EXCHANGE'));
    assert.ok(cardSrc.includes('SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK'));
    assert.ok(cardSrc.includes('SizeExchangeResolutionStatus.FREESIZE_OR_BOUNDARY'));
    assert.ok(cardSrc.includes('SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW'));
    assert.ok(cardSrc.includes('SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA'));
    assert.ok(cardSrc.includes('SizeExchangeResolutionStatus.ORDER_NOT_DELIVERED'));

    // StorefrontChatDrawer wires SizeExchangeChatCard cleanly
    assert.ok(drawerSrc.includes('<SizeExchangeChatCard'));
    assert.ok(drawerSrc.includes('requireAuthForService'));
    assert.ok(drawerSrc.includes('handleSelectSizeExchangeItem'));
    assert.ok(drawerSrc.includes('handleSizeExchangeSubmitSuccess'));
    assert.ok(drawerSrc.includes('handleSizeExchangeRequestHumanSupport'));

    // Unified RMA + CSKH progress card requirements (Zero-Click Auto-Assign)
    assert.ok(
      cardSrc.includes(
        'data-testid="storefront-chat-unified-rma-progress-card"',
      ),
    );
    assert.ok(cardSrc.includes('Mã phiếu: #'));
    assert.ok(cardSrc.includes('Xem tiến độ tại Chi tiết đơn hàng →'));
    assert.equal(
      cardSrc.includes('Gửi chuyên viên CSKH duyệt hỗ trợ'),
      false,
      'SizeExchangeChatCard must NEVER render a duplicate "Gửi chuyên viên CSKH duyệt hỗ trợ" button',
    );

    assert.deepEqual(
      resolveUnifiedRmaProgressStatusVi({
        sessionStatus: ChatSessionStatus.AGENT_HANDLING,
        autoDispatched: true,
      }),
      {
        label: 'Đã phân công chuyên viên CSKH xử lý đổi size',
        isAssigned: true,
      },
    );
    assert.deepEqual(
      resolveUnifiedRmaProgressStatusVi({
        sessionStatus: ChatSessionStatus.ESCALATED_TO_HUMAN,
        autoDispatched: false,
      }),
      {
        label: 'Đang kết nối chuyên viên CSKH phụ trách',
        isAssigned: false,
      },
    );
  });
});
