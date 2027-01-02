import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ChatSenderType,
  DEFAULT_SHOWROOM_OPENING_HOURS_VI,
  DEFAULT_SHOWROOM_STOCK_DISCLAIMER_VI,
  ErrorCode,
  IN_STORE_RESERVATION_PAYMENT_METHOD,
  InStoreReservationAntiHoardViolationCode,
  InStoreReservationStatus,
  O2OInteractionChannel,
  type InStoreReservationResponse,
  type ShowroomAvailabilityResult,
  type ShowroomStockBranch,
} from '@atelier/contracts';
import {
  ORDER_CONFIRMATION_CTA_VI,
  ORDER_CONFIRMATION_HEADER_VI,
  OrderConfirmationRichCard,
  buildOrderConfirmationCardFromReservation,
  formatDepositAmountVi,
  formatReservationExpiryVi,
  normalizeOrderConfirmationCard,
  resolveOrderLookupHref,
  resolveReceiptHref,
  sanitizeSafeExternalHttpUrl,
} from './OrderConfirmationRichCard';
import {
  SHOWROOM_HOLD_CTA_VI,
  ShowroomAvailabilityCard,
  buildDisplayShowroomBranches,
  buildInStoreReservationRequestPayload,
  formatDistanceKmVi,
  formatShowroomSkuPillLabel,
  mapInStoreReservationErrorVi,
  resolveDefaultReservableSkuId,
  submitInStoreReservation,
  validateVietnameseReservationPhone,
} from './ShowroomAvailabilityCard';
import {
  extractOrderConfirmationCardFromMessage,
  extractSendMessageResult,
  extractShowroomAvailabilityFromMessage,
  normalizeChatMessage,
  normalizeShowroomAvailabilityResult,
  upsertChatMessage,
} from './storefront-chat-api';

(globalThis as { React?: typeof React }).React = React;

const REPO_ROOT = path.resolve(process.cwd(), '..', '..');
const originalFetch = globalThis.fetch;
const originalDocument = (globalThis as { document?: unknown }).document;

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function makeBranch(
  idx: number,
  overrides?: Partial<ShowroomStockBranch>,
): ShowroomStockBranch {
  return {
    warehouseId: `11111111-1111-4111-8111-11111111110${idx}`,
    warehouseCode: `SR-HCM-0${idx}`,
    warehouseName: `Showroom TryVibe Quận ${idx} — Flagship Boutique Đường Hai Bà Trưng`,
    provinceCity: 'TP. Hồ Chí Minh',
    districtName: `Quận ${idx}`,
    streetAddress: `${100 + idx} Hai Bà Trưng, Phường Đa Kao, Quận ${idx}, TP. Hồ Chí Minh`,
    googleMapsUrl: `https://maps.google.com/?q=TryVibe+Q${idx}`,
    latitude: 10.77 + idx * 0.01,
    longitude: 106.69 + idx * 0.01,
    openingHoursVi: DEFAULT_SHOWROOM_OPENING_HOURS_VI,
    distanceKm: idx === 1 ? null : 1.25 * idx,
    availableQty: 4 + idx,
    isRequestedArea: idx === 1,
    eligibleForZeroVndHold: true,
    availableSkus: [
      {
        skuId: `22222222-2222-4222-8222-22222222220${idx}`,
        skuCode: `LINEN-TRANG-M-${idx}`,
        variantId: null,
        colorName: 'Trắng Ngà',
        sizeCode: 'M',
        availableQty: 3,
        eligibleForZeroVndHold: true,
      },
      {
        skuId: `33333333-3333-4333-8333-33333333330${idx}`,
        skuCode: `LINEN-BE-L-${idx}`,
        variantId: null,
        colorName: 'Kem Be',
        sizeCode: 'L',
        availableQty: 1,
        eligibleForZeroVndHold: false,
      },
    ],
    ...overrides,
  };
}

function makeAvailabilityResult(
  overrides?: Partial<ShowroomAvailabilityResult>,
): ShowroomAvailabilityResult {
  const q1 = makeBranch(1, { isRequestedArea: true, distanceKm: null });
  const q3 = makeBranch(3, { isRequestedArea: false, distanceKm: 1.8 });
  return {
    productId: 'spu-linen-01',
    variantId: 'var-linen-trang',
    skuId: q1.availableSkus[0]!.skuId,
    productName: 'Áo Sơ Mi Linen Pháp Phom Suông Cao Cấp',
    requestedProvince: 'TP. Hồ Chí Minh',
    requestedDistrict: 'Quận 1',
    requestedAreaHasStock: true,
    requestedAreaMatch: q1,
    requestedAreaBranches: [q1],
    nearestFallbacks: [q3],
    totalAvailableAcrossShowrooms: 12,
    channel: O2OInteractionChannel.WEB_STOREFRONT,
    googleMapsLinksStripped: false,
    disclaimerVi: DEFAULT_SHOWROOM_STOCK_DISCLAIMER_VI,
    checkedAt: '2026-12-24T08:00:00.000Z',
    ...overrides,
  };
}

function makeReservationResponse(
  overrides?: Partial<InStoreReservationResponse>,
): InStoreReservationResponse {
  return {
    orderId: '99999999-9999-4999-8999-999999999999',
    orderCode: 'ORD-RSV-20261224-AB12CD',
    reservationId: 'ORD-RSV-20261224-AB12CD',
    paymentMethod: IN_STORE_RESERVATION_PAYMENT_METHOD,
    depositRequiredVnd: 0,
    estimatedTotalVnd: 1_290_000,
    reservationStatus: InStoreReservationStatus.HOLDING,
    reservationChannel: O2OInteractionChannel.WEB_STOREFRONT,
    pickupWarehouseId: '11111111-1111-4111-8111-111111111101',
    pickupWarehouseCode: 'SR-HCM-01',
    pickupWarehouseName: 'Showroom TryVibe Quận 1 — Flagship Boutique',
    pickupAddressVi: '101 Hai Bà Trưng, Phường Đa Kao, Quận 1, TP. Hồ Chí Minh',
    googleMapsUrl: 'https://maps.google.com/?q=TryVibe+Q1',
    maskedCustomerPhone: '090***4567',
    customerName: 'Minh Anh',
    items: [
      {
        skuId: '22222222-2222-4222-8222-222222222201',
        skuCode: 'LINEN-TRANG-M-1',
        productId: 'spu-linen-01',
        productName: 'Áo Sơ Mi Linen Pháp Phom Suông',
        colorName: 'Trắng Ngà',
        sizeCode: 'M',
        imageUrl: null,
        qty: 1,
        unitPriceVnd: 1_290_000,
      },
    ],
    holdHours: 24,
    reservationExpiresAt: '2026-12-25T08:00:00.000Z',
    lookupUrl: '/tra-cuu-don-hang?code=ORD-RSV-20261224-AB12CD',
    qrPayload: 'TRYVIBE:RSV:ORD-RSV-20261224-AB12CD:SR-HCM-01',
    checkedInAt: null,
    releasedAt: null,
    createdAt: '2026-12-24T08:00:00.000Z',
    ...overrides,
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalDocument === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    (globalThis as { document?: unknown }).document = originalDocument;
  }
});

describe('1. ShowroomAvailabilityCard & OrderConfirmationRichCard — Pure Helpers & Formatting', () => {
  it('deduplicates requested area and nearest Geo-Fallback branches and formats distances/pills/phones cleanly', () => {
    const result = makeAvailabilityResult();
    const branches = buildDisplayShowroomBranches(result);
    assert.equal(branches.length, 2);
    assert.equal(branches[0]?.matchMode, 'REQUESTED_AREA');
    assert.equal(branches[1]?.matchMode, 'GEO_FALLBACK');

    assert.equal(formatDistanceKmVi(null), null);
    assert.equal(formatDistanceKmVi(-1), null);
    assert.equal(formatDistanceKmVi(0.05), '< 0,1 km');
    assert.ok(formatDistanceKmVi(2.4)?.includes('km'));

    const skuLabel = formatShowroomSkuPillLabel(branches[0]!.availableSkus[0]!);
    assert.equal(skuLabel, 'Trắng Ngà · Size M');

    assert.equal(
      resolveDefaultReservableSkuId(branches[0]!, 'fallback-sku'),
      branches[0]!.availableSkus[0]!.skuId,
    );
    assert.equal(
      resolveDefaultReservableSkuId(
        makeBranch(2, { availableSkus: [] }),
        'fallback-sku',
      ),
      'fallback-sku',
    );

    assert.equal(validateVietnameseReservationPhone('0901 234 567').valid, true);
    assert.equal(
      validateVietnameseReservationPhone('+84-901-234-567').valid,
      true,
    );
    assert.equal(validateVietnameseReservationPhone('').valid, false);
    assert.equal(validateVietnameseReservationPhone('12345').valid, false);
    assert.equal(validateVietnameseReservationPhone('abc-phone').valid, false);
  });

  it('builds zero-price-field reservation payloads and enforces safe URL/href sanitization', () => {
    const payload = buildInStoreReservationRequestPayload({
      pickupWarehouseId: '11111111-1111-4111-8111-111111111101',
      pickupWarehouseCode: 'SR-HCM-01',
      customerPhone: '0901 234 567',
      customerName: '   ',
      holdHours: 99,
      items: [
        { skuId: 'sku-1', qty: 1 },
        { skuId: 'sku-2', qty: 1 },
        { skuId: 'sku-3', qty: 1 },
        { skuId: 'sku-4', qty: 1 },
      ],
    });

    assert.equal(payload.customerName, 'Khách hàng Showroom');
    assert.equal(payload.customerPhone, '0901234567');
    assert.equal(payload.holdHours, 48);
    assert.equal(payload.items.length, 3);
    const forbiddenKeyRe =
      /price|amount|total|subtotal|discount|deposit|cost|wac|cogs|margin/i;
    for (const key of Object.keys(payload)) {
      assert.equal(
        forbiddenKeyRe.test(key),
        false,
        `Reservation payload must never include client price field "${key}"`,
      );
    }

    assert.equal(formatDepositAmountVi(0), '0 VNĐ');
    assert.equal(formatDepositAmountVi(null), '0 VNĐ');
    assert.ok(formatDepositAmountVi(350_000).endsWith('VNĐ'));
    assert.ok(formatReservationExpiryVi('2026-12-25T08:00:00.000Z'));
    assert.equal(formatReservationExpiryVi('not-a-date'), null);

    assert.equal(
      resolveOrderLookupHref('ORD-RSV-20261224-AB12CD'),
      '/tra-cuu-don-hang?code=ORD-RSV-20261224-AB12CD',
    );
    assert.equal(
      resolveOrderLookupHref('ORD-RSV-1', '//evil.example/phish'),
      '/tra-cuu-don-hang?code=ORD-RSV-1',
    );
    assert.equal(
      resolveOrderLookupHref('ORD-RSV-1', '/\\evil.example'),
      '/tra-cuu-don-hang?code=ORD-RSV-1',
    );
    assert.equal(resolveReceiptHref('RCP-2026-0099'), '/bien-lai/RCP-2026-0099');
    assert.equal(resolveReceiptHref('../etc/passwd'), null);
    assert.equal(
      sanitizeSafeExternalHttpUrl('https://maps.google.com/?q=TryVibe'),
      'https://maps.google.com/?q=TryVibe',
    );
    assert.equal(sanitizeSafeExternalHttpUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeSafeExternalHttpUrl('//evil.com'), null);
    assert.equal(
      sanitizeSafeExternalHttpUrl('https://user:pass@maps.google.com/'),
      null,
    );
  });
});

describe('2. Anti-Hoarding Vietnamese Error Mapping & Reservation BFF Submission', () => {
  it('maps every Anti-Hoarding 400/403/409 violation code cleanly into Vietnamese with zero tech jargon', () => {
    const cases: Array<{
      code: string;
      status: number;
      expectedSubstring: string;
    }> = [
      {
        code: InStoreReservationAntiHoardViolationCode.MAX_ACTIVE_HOLDS_EXCEEDED,
        status: 409,
        expectedSubstring: 'tối đa 2 phiếu giữ mẫu',
      },
      {
        code: InStoreReservationAntiHoardViolationCode.MAX_SKUS_PER_HOLD_EXCEEDED,
        status: 400,
        expectedSubstring: 'tối đa 3 sản phẩm',
      },
      {
        code: InStoreReservationAntiHoardViolationCode.FLASH_SALE_BLOCKED,
        status: 409,
        expectedSubstring: 'Flash Sale',
      },
      {
        code: 'LOW_STOCK_HOLD_BLOCKED',
        status: 409,
        expectedSubstring: 'dưới 2 sản phẩm',
      },
      {
        code: InStoreReservationAntiHoardViolationCode.BRANCH_LOW_STOCK_BELOW_THRESHOLD,
        status: 409,
        expectedSubstring: 'dưới 2 sản phẩm',
      },
      {
        code: InStoreReservationAntiHoardViolationCode.NO_SHOW_TEMP_BLOCKED,
        status: 403,
        expectedSubstring: 'tạm khóa đặt giữ mẫu 0₫ trong 7 ngày',
      },
      {
        code: InStoreReservationAntiHoardViolationCode.INVALID_SHOWROOM_WAREHOUSE,
        status: 400,
        expectedSubstring: 'tạm ngưng nhận giữ mẫu',
      },
      {
        code: ErrorCode.CSRF_INVALID,
        status: 403,
        expectedSubstring: 'Phiên bảo mật',
      },
    ];

    for (const c of cases) {
      const mapped = mapInStoreReservationErrorVi({
        status: c.status,
        code: c.code,
        message: 'raw error',
      });
      assert.equal(mapped.violationCode, c.code);
      assert.ok(
        mapped.friendlyErrorVi.includes(c.expectedSubstring),
        `Expected ${c.code} message to include "${c.expectedSubstring}", got "${mapped.friendlyErrorVi}"`,
      );
    }

    // Scrubs leaked technical jargon from generic 409/400 messages
    const scrubbed = mapInStoreReservationErrorVi({
      status: 409,
      code: ErrorCode.CONFLICT,
      message: 'SQLSTATE 23505 in PostgreSQL PGlite via Ollama',
    });
    assert.equal(/SQLSTATE|PostgreSQL|PGlite|Ollama/i.test(scrubbed.friendlyErrorVi), false);
  });

  it('posts reservation with CSRF header to /bff/v1/storefront/reservations/in-store and handles 200 OK & 409 Anti-Hoarding', async () => {
    (globalThis as { document?: { cookie: string } }).document = {
      cookie: 'other=1; atelier_csrf_token=csrf-rsv-2026',
    };

    const recorded: Array<{ url: string; csrf: string | null; body: unknown }> = [];
    let callIdx = 0;

    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      callIdx += 1;
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      recorded.push({
        url,
        csrf: headers.get('x-csrf-token'),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      });

      if (callIdx === 1) {
        return new Response(
          JSON.stringify({
            success: true,
            data: makeReservationResponse(),
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({
          success: false,
          data: null,
          error: {
            code: InStoreReservationAntiHoardViolationCode.MAX_ACTIVE_HOLDS_EXCEEDED,
            message: 'Limit exceeded',
            details: {
              violationCode:
                InStoreReservationAntiHoardViolationCode.MAX_ACTIVE_HOLDS_EXCEEDED,
            },
          },
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const okRes = await submitInStoreReservation({
      pickupWarehouseId: '11111111-1111-4111-8111-111111111101',
      pickupWarehouseCode: 'SR-HCM-01',
      customerPhone: '0901234567',
      customerName: 'Minh Anh',
      items: [{ skuId: '22222222-2222-4222-8222-222222222201', qty: 1 }],
    });

    assert.equal(okRes.ok, true);
    assert.equal(okRes.data?.orderCode, 'ORD-RSV-20261224-AB12CD');
    assert.equal(okRes.data?.depositRequiredVnd, 0);
    assert.ok(
      recorded[0]?.url.endsWith('/bff/v1/storefront/reservations/in-store'),
    );
    assert.equal(recorded[0]?.csrf, 'csrf-rsv-2026');

    const conflictRes = await submitInStoreReservation(
      {
        pickupWarehouseId: '11111111-1111-4111-8111-111111111101',
        customerPhone: '0901234567',
        items: [{ skuId: '22222222-2222-4222-8222-222222222201', qty: 1 }],
      },
      { endpoint: '/api/v1/storefront/reservations/in-store' },
    );

    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.status, 409);
    assert.equal(
      conflictRes.violationCode,
      InStoreReservationAntiHoardViolationCode.MAX_ACTIVE_HOLDS_EXCEEDED,
    );
    assert.ok(conflictRes.friendlyErrorVi?.includes('tối đa 2 phiếu giữ mẫu'));
    assert.ok(
      recorded[1]?.url.endsWith('/api/v1/storefront/reservations/in-store'),
    );
  });
});

describe('3. Message Metadata Normalization & Server-Rendered Quiet Luxury Rich Cards', () => {
  it('extracts metadata.showroomAvailability & metadata.orderConfirmationCard without duplicating product recommendations', () => {
    const emptyMap = new Map();
    const availability = makeAvailabilityResult();
    const reservation = makeReservationResponse();
    const orderCard = buildOrderConfirmationCardFromReservation(reservation, {
      receiptCode: 'RCP-2026-0099',
    });

    const normalized = normalizeChatMessage(
      {
        id: 'msg-o2o-1',
        senderType: ChatSenderType.AI_ASSISTANT,
        contentRedacted: 'Chi nhánh Quận 1 hiện còn hàng mẫu Áo Sơ Mi Linen ạ.',
        metadata: {
          showroomAvailability: availability,
          orderConfirmationCard: orderCard,
          internalRoutingTier: 'SHOULD_NOT_LEAK',
        },
        createdAt: '2026-12-24T08:05:00.000Z',
      },
      emptyMap,
      emptyMap,
    );

    assert.ok(normalized);
    assert.equal(normalized.recommendedProducts, undefined);
    assert.equal(
      extractShowroomAvailabilityFromMessage(normalized)?.requestedDistrict,
      'Quận 1',
    );
    assert.equal(
      extractOrderConfirmationCardFromMessage(normalized)?.orderCode,
      'ORD-RSV-20261224-AB12CD',
    );
    assert.equal(
      extractOrderConfirmationCardFromMessage(normalized)?.receiptCode,
      'RCP-2026-0099',
    );
    assert.equal(
      'internalRoutingTier' in (normalized.metadata ?? {}),
      false,
      'Internal metadata fields must never leak onto UiChatMessage',
    );

    // Send response + upsert preserve both cards
    const sendRes = extractSendMessageResult(
      {
        reply: 'Đã giữ mẫu thành công.',
        metadata: { orderConfirmationCard: orderCard },
        session: {
          id: 'sess-o2o-1',
          sessionCode: 'CS-O2O-01',
          channel: 'STOREFRONT',
          status: 'ACTIVE',
          createdAt: '2026-12-24T08:00:00.000Z',
          updatedAt: '2026-12-24T08:05:00.000Z',
        },
      },
      emptyMap,
      emptyMap,
    );
    assert.equal(
      sendRes.assistantMessage?.orderConfirmationCard?.orderCode,
      'ORD-RSV-20261224-AB12CD',
    );

    const merged = upsertChatMessage([normalized], {
      ...normalized,
      showroomAvailability: undefined,
      orderConfirmationCard: undefined,
      metadata: undefined,
    });
    assert.equal(merged[0]?.showroomAvailability?.requestedDistrict, 'Quận 1');
    assert.equal(
      merged[0]?.orderConfirmationCard?.orderCode,
      'ORD-RSV-20261224-AB12CD',
    );

    // Snake_case normalization check
    assert.equal(
      normalizeShowroomAvailabilityResult({
        requested_area_has_stock: false,
        requested_district: 'Thủ Đức',
        nearest_fallbacks: [makeBranch(2, { isRequestedArea: false })],
      })?.requestedDistrict,
      'Thủ Đức',
    );
    assert.equal(
      normalizeOrderConfirmationCard({
        order_code: 'ORD-RSV-20261224-XYZ',
        deposit_required_vnd: 0,
        total_amount_vnd: 990_000,
        receipt_number: 'RCP-7788',
        items: [],
      })?.receiptCode,
      'RCP-7788',
    );
  });

  it('renders OrderConfirmationRichCard (0 VNĐ highlight, lookup/receipt CTAs, PaginationBar) and ShowroomAvailabilityCard (Geo-Fallback + PaginationBar)', () => {
    const manyItems = Array.from({ length: 7 }, (_, i) => ({
      skuId: `sku-${i + 1}`,
      skuCode: `TV-SKU-0${i + 1}`,
      productName: `Thiết Kế Cao Cấp TryVibe Số ${i + 1}`,
      colorName: 'Kem Ngà',
      sizeCode: 'M',
      qty: 1,
      unitPriceVnd: 1_000_000,
      imageUrl: null,
    }));

    const orderCard = buildOrderConfirmationCardFromReservation(
      makeReservationResponse({
        estimatedTotalVnd: 7_000_000,
        items: manyItems.map((it) => ({ ...it, productId: 'spu-1' })),
      }),
      { receiptCode: 'RCP-2026-5555' },
    );

    const orderHtml = renderToStaticMarkup(
      React.createElement(OrderConfirmationRichCard, { card: orderCard }),
    );
    assert.ok(orderHtml.includes(ORDER_CONFIRMATION_HEADER_VI));
    assert.ok(orderHtml.includes('ORD-RSV-20261224-AB12CD'));
    assert.ok(orderHtml.includes('Showroom TryVibe Quận 1'));
    assert.ok(orderHtml.includes('Tổng tiền'));
    assert.ok(orderHtml.includes('Số tiền đặt trước:'));
    assert.ok(orderHtml.includes('0 VNĐ'));
    assert.ok(orderHtml.includes(ORDER_CONFIRMATION_CTA_VI));
    assert.ok(
      orderHtml.includes('/tra-cuu-don-hang?code=ORD-RSV-20261224-AB12CD'),
    );
    assert.ok(orderHtml.includes('/bien-lai/RCP-2026-5555'));
    assert.ok(orderHtml.includes('order-confirmation-items-pagination'));
    assert.ok(orderHtml.includes('Hiển thị'));

    // ShowroomAvailabilityCard in Geo-Fallback mode with 6 showrooms triggers PaginationBar
    const fallbackBranches = [2, 3, 4, 5, 6, 7].map((idx) =>
      makeBranch(idx, { isRequestedArea: false, distanceKm: idx * 0.9 }),
    );
    const geoFallbackResult = makeAvailabilityResult({
      requestedDistrict: 'Thủ Đức',
      requestedAreaHasStock: false,
      requestedAreaMatch: null,
      requestedAreaBranches: [fallbackBranches[5]!],
      nearestFallbacks: fallbackBranches.slice(0, 5),
    });
    const showroomHtml = renderToStaticMarkup(
      React.createElement(ShowroomAvailabilityCard, {
        result: geoFallbackResult,
      }),
    );
    assert.ok(showroomHtml.includes('Gợi ý chi nhánh gần nhất'));
    assert.ok(showroomHtml.includes(SHOWROOM_HOLD_CTA_VI));
    assert.ok(showroomHtml.includes('Google Maps'));
    assert.ok(showroomHtml.includes('showroom-availability-pagination'));
    assert.ok(showroomHtml.includes('Hiển thị'));
    assert.ok(showroomHtml.includes('tabular-nums'));
  });
});

describe('4. Static Guardrails — Quiet Luxury Tokens, Pagination, Overflow, Brand & Zero Tech Leaks', () => {
  it('enforces Quiet Luxury palette, PaginationBar, overflow-x-auto, zero banned jargon, and minimal drawer wiring', () => {
    const showroomSrc = readRepoFile(
      'apps/storefront/src/components/chat/ShowroomAvailabilityCard.tsx',
    );
    const orderSrc = readRepoFile(
      'apps/storefront/src/components/chat/OrderConfirmationRichCard.tsx',
    );
    const drawerSrc = readRepoFile(
      'apps/storefront/src/components/chat/StorefrontChatDrawer.tsx',
    );

    for (const [name, src] of [
      ['ShowroomAvailabilityCard.tsx', showroomSrc],
      ['OrderConfirmationRichCard.tsx', orderSrc],
    ] as const) {
      assert.ok(src.includes('#FFFFFF'), `${name} must use clean white #FFFFFF`);
      assert.ok(src.includes('#111111'), `${name} must use retail ink #111111`);
      assert.ok(src.includes('#E5E5E3'), `${name} must use hairline border #E5E5E3`);
      assert.ok(src.includes('#666660'), `${name} must use muted neutral #666660`);
      assert.ok(src.includes('usePagination'), `${name} must use usePagination`);
      assert.ok(src.includes('PaginationBar'), `${name} must use PaginationBar`);
      assert.ok(
        src.includes('overflow-x-auto w-full'),
        `${name} must wrap list/table with overflow-x-auto w-full`,
      );
      assert.ok(
        src.includes('whitespace-nowrap'),
        `${name} must use whitespace-nowrap`,
      );
      assert.ok(
        src.includes('tabular-nums'),
        `${name} must use tabular-nums`,
      );
      assert.ok(src.includes('truncate'), `${name} must truncate long text`);
      assert.ok(src.includes('title='), `${name} must expose title on truncated text`);

      assert.equal(src.includes('Math.random('), false);
      assert.equal(src.includes('setInterval('), false);
      assert.equal(src.includes('TryVibe Atelier'), false);
      assert.equal(src.includes(['cost', 'PriceVnd'].join('')), false);

      const banned = [
        /\bqwen\b/i,
        /\bOllama\b/i,
        /\bHNSW\b/i,
        /\bRMA_REQUEST\b/,
        /\bNO_GROUNDED_EVIDENCE\b/,
        /\bPostgreSQL\b/i,
      ];
      for (const re of banned) {
        assert.equal(re.test(src), false, `${name} must not contain ${re}`);
      }
    }

    assert.ok(drawerSrc.includes('<ShowroomAvailabilityCard'));
    assert.ok(drawerSrc.includes('<OrderConfirmationRichCard'));
    assert.ok(drawerSrc.includes('extractShowroomAvailabilityFromMessage'));
    assert.ok(drawerSrc.includes('extractOrderConfirmationCardFromMessage'));
  });
});
