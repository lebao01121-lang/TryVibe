import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { OrderChannel, OrderStatus, PaymentMethod } from '@atelier/contracts';
import { computeWarranty365Status } from '../features/orders/OrderTaxDocumentsSection';
import {
  formatWarehouseLabel,
  ORDER_CHANNEL_LABELS_VI,
  sanitizeCustomerTrackingTextVi,
} from '../features/orders/shipment-helpers';
import {
  computeTryVibeReceiptTotals,
  orderHasIssuedSoftReceipt,
} from '../features/orders/TryVibeReceiptDocumentView';

const STOREFRONT_ROOT = path.resolve(__dirname, '..', '..');

function readStorefrontFile(relPath: string): string {
  return fs.readFileSync(path.join(STOREFRONT_ROOT, relPath), 'utf8');
}

const LEGACY_ANTIQUE_HEX_RE =
  /#(?:EBCF8F|B08A4A|8A672C|FBF7EF|F4EBDA|EBD9B4|1C1410|C5A059|FAF7F0)\b/i;
const FORBIDDEN_BRAND_RE =
  /TryVibe Atelier|TRYVIBE ATELIER|Atelier Luxury|Fashion Atelier/i;

function assertCleanMinimalistFile(name: string, src: string): void {
  assert.equal(
    LEGACY_ANTIQUE_HEX_RE.test(src),
    false,
    `${name} must not retain legacy antique gold/cream/espresso hex tokens`,
  );
  assert.equal(
    FORBIDDEN_BRAND_RE.test(src),
    false,
    `${name} must not contain legacy Atelier brand copy`,
  );
  assert.equal(
    /\bMath\.random\s*\(/.test(src),
    false,
    `${name} must not call Math.random()`,
  );
}

describe('Phase 4 Minimalist Retail Storefront (Orders, Receipts, Cart/Checkout & 5-Tier VIP Account)', () => {
  it('verifies OrderDetailClient, OrderLookupClient, OrderTaxDocumentsSection, TryVibeReceiptDocumentView & ReceiptVerifyClient Minimalist Retail invariants + 365-day warranty', () => {
    const orderDetailSrc = readStorefrontFile(
      'src/features/orders/OrderDetailClient.tsx',
    );
    const orderLookupSrc = readStorefrontFile(
      'src/features/orders/OrderLookupClient.tsx',
    );
    const taxDocsSrc = readStorefrontFile(
      'src/features/orders/OrderTaxDocumentsSection.tsx',
    );
    const receiptViewSrc = readStorefrontFile(
      'src/features/orders/TryVibeReceiptDocumentView.tsx',
    );
    const ordersLoadingSrc = readStorefrontFile('src/app/don-hang/loading.tsx');
    const receiptVerifySrc = readStorefrontFile(
      'src/app/bien-lai/[token]/ReceiptVerifyClient.tsx',
    );
    const receiptPageSrc = readStorefrontFile(
      'src/app/bien-lai/[token]/page.tsx',
    );
    const lookupPageSrc = readStorefrontFile(
      'src/app/tra-cuu-don-hang/page.tsx',
    );
    const shipmentHelpersSrc = readStorefrontFile(
      'src/features/orders/shipment-helpers.ts',
    );

    for (const [name, src] of [
      ['OrderDetailClient.tsx', orderDetailSrc],
      ['OrderLookupClient.tsx', orderLookupSrc],
      ['OrderTaxDocumentsSection.tsx', taxDocsSrc],
      ['TryVibeReceiptDocumentView.tsx', receiptViewSrc],
      ['shipment-helpers.ts', shipmentHelpersSrc],
      ['don-hang/loading.tsx', ordersLoadingSrc],
      ['ReceiptVerifyClient.tsx', receiptVerifySrc],
      ['bien-lai/[token]/page.tsx', receiptPageSrc],
      ['tra-cuu-don-hang/page.tsx', lookupPageSrc],
    ] as const) {
      assertCleanMinimalistFile(name, src);
    }

    // Minimalist Retail tokens on all primary order/receipt UI files
    for (const [name, src] of [
      ['OrderDetailClient.tsx', orderDetailSrc],
      ['OrderLookupClient.tsx', orderLookupSrc],
      ['OrderTaxDocumentsSection.tsx', taxDocsSrc],
      ['TryVibeReceiptDocumentView.tsx', receiptViewSrc],
      ['ReceiptVerifyClient.tsx', receiptVerifySrc],
    ] as const) {
      for (const token of [
        '#FFFFFF',
        '#F6F6F5',
        '#E5E5E3',
        '#111111',
        '#666660',
        '#C81E1E',
        '#15803D',
      ]) {
        assert.ok(
          src.includes(token),
          `${name} must use Minimalist Retail token ${token}`,
        );
      }
    }

    // 365-day electronic warranty & 14-day exchange cards on Detail + Lookup
    for (const [name, src] of [
      ['OrderDetailClient.tsx', orderDetailSrc],
      ['OrderLookupClient.tsx', orderLookupSrc],
    ] as const) {
      assert.ok(
        src.includes('data-testid="order-warranty-365-card"'),
        `${name} must render data-testid="order-warranty-365-card"`,
      );
      assert.ok(
        src.includes('Bảo hành 365 ngày'),
        `${name} must include 365-day warranty heading/copy`,
      );
      assert.ok(
        src.includes('Hư là sửa miễn phí'),
        `${name} must explain free garment repair warranty`,
      );
      assert.ok(
        src.includes('Đổi trả trong 14 ngày'),
        `${name} must mention 14-day exchange policy`,
      );
      assert.ok(
        src.includes('PaginationBar'),
        `${name} must keep PaginationBar on order lists`,
      );
    }

    // Critical preserved invariants
    assert.ok(orderDetailSrc.includes('<OrderTaxDocumentsSection'));
    assert.ok(orderDetailSrc.includes('sanitizeSafeMediaUrl'));
    assert.ok(orderDetailSrc.includes('createStorefrontSocket('));
    for (const taxTestId of [
      'data-testid="preview-soft-receipt-btn"',
      'data-testid="download-receipt-pdf-btn"',
      'data-testid="download-einvoice-pdf-btn"',
      'data-testid="download-einvoice-xml-btn"',
    ]) {
      assert.ok(
        taxDocsSrc.includes(taxTestId),
        `OrderTaxDocumentsSection.tsx must preserve ${taxTestId}`,
      );
    }
    assert.ok(receiptViewSrc.includes('overflow-x-auto w-full'));
    assert.ok(receiptViewSrc.includes('whitespace-nowrap'));
    assert.ok(receiptViewSrc.includes('tabular-nums'));
    assert.ok(receiptVerifySrc.includes('TryVibe Fashion Store'));
    assert.ok(receiptVerifySrc.includes('FASHION STORE'));
    assert.ok(receiptPageSrc.includes('TryVibe Fashion Store'));
    assert.ok(lookupPageSrc.includes('TryVibe Fashion Store'));

    // Runtime verification of warranty day countdown & receipt arithmetic invariants
    const nowMs = Date.parse('2026-12-25T10:00:00.000Z');
    const activeWarranty = computeWarranty365Status(
      OrderStatus.DELIVERED,
      '2026-12-15T10:00:00.000Z',
      null,
      nowMs,
    );
    assert.equal(activeWarranty.state, 'active');
    assert.equal(activeWarranty.remainingWarrantyDays, 355);
    assert.equal(activeWarranty.remainingExchangeDays, 4);

    const expiredWarranty = computeWarranty365Status(
      OrderStatus.COMPLETED,
      '2025-11-01T10:00:00.000Z',
      null,
      nowMs,
    );
    assert.equal(expiredWarranty.state, 'expired');
    assert.equal(expiredWarranty.remainingWarrantyDays, 0);

    const pendingWarranty = computeWarranty365Status(
      OrderStatus.SHIPPED,
      null,
      '2026-12-24T10:00:00.000Z',
      nowMs,
    );
    assert.equal(pendingWarranty.state, 'pending');

    const cancelledWarranty = computeWarranty365Status(
      OrderStatus.CANCELLED,
      null,
      '2026-12-24T10:00:00.000Z',
      nowMs,
    );
    assert.equal(cancelledWarranty.state, 'inactive');

    const lateRefundWarranty = computeWarranty365Status(
      OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
      null,
      '2026-12-24T10:00:00.000Z',
      nowMs,
    );
    assert.equal(lateRefundWarranty.state, 'inactive');
    assert.equal(lateRefundWarranty.remainingWarrantyDays, 0);
    assert.equal(lateRefundWarranty.remainingExchangeDays, 0);
    assert.equal(lateRefundWarranty.expiresAtIso, null);

    // Invalid deliveredAt must fall back to valid fallbackIso without NaN
    const fallbackWarranty = computeWarranty365Status(
      OrderStatus.DELIVERED,
      'not-a-valid-date',
      '2026-12-20T10:00:00.000Z',
      nowMs,
    );
    assert.equal(fallbackWarranty.state, 'active');
    assert.equal(fallbackWarranty.remainingWarrantyDays, 360);
    assert.equal(fallbackWarranty.remainingExchangeDays, 9);
    assert.ok(fallbackWarranty.expiresAtIso !== null);

    // Missing or all-invalid dates on delivered orders must NOT fabricate 365/14 or NaN
    const missingDatesWarranty = computeWarranty365Status(
      OrderStatus.DELIVERED,
      'bad-date',
      null,
      nowMs,
    );
    assert.equal(missingDatesWarranty.state, 'active');
    assert.equal(missingDatesWarranty.remainingWarrantyDays, 0);
    assert.equal(missingDatesWarranty.remainingExchangeDays, 0);
    assert.equal(missingDatesWarranty.expiresAtIso, null);

    // Non-finite nowMs must guard against NaN
    const nonFiniteNowWarranty = computeWarranty365Status(
      OrderStatus.DELIVERED,
      new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      null,
      Number.NaN,
    );
    assert.equal(Number.isFinite(nonFiniteNowWarranty.remainingWarrantyDays), true);
    assert.equal(Number.isFinite(nonFiniteNowWarranty.remainingExchangeDays), true);
    assert.equal(nonFiniteNowWarranty.state, 'active');
    assert.ok(nonFiniteNowWarranty.remainingWarrantyDays > 0);

    const totals = computeTryVibeReceiptTotals({
      amountVnd: 1_890_000,
      subtotalVnd: 2_000_000,
      discountVnd: 110_000,
      shippingFeeVnd: 0,
      vatRatePct: 8,
    });
    assert.equal(totals.grandTotalVnd, 1_890_000);
    assert.equal(totals.discrepancyVnd, 0);
    assert.equal(
      orderHasIssuedSoftReceipt({
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paidAt: null,
      }),
      true,
    );
  });

  it('verifies YaMeCartDrawer, /gio-hang & CheckoutPageClient freeship progress, YaMe Minimalist Retail tokens & PaginationBar unconditionally', () => {
    const cartDrawerSrc = readStorefrontFile(
      'src/components/layout/YaMeCartDrawer.tsx',
    );
    const cartPageSrc = readStorefrontFile('src/app/gio-hang/page.tsx');
    const checkoutSrc = readStorefrontFile(
      'src/features/checkout/CheckoutPageClient.tsx',
    );
    const paymentResultSrc = readStorefrontFile(
      'src/features/checkout/PaymentResultClient.tsx',
    );

    for (const [name, src] of [
      ['YaMeCartDrawer.tsx', cartDrawerSrc],
      ['app/gio-hang/page.tsx', cartPageSrc],
      ['CheckoutPageClient.tsx', checkoutSrc],
      ['PaymentResultClient.tsx', paymentResultSrc],
    ] as const) {
      assertCleanMinimalistFile(name, src);
    }

    for (const token of [
      '#FFFFFF',
      '#F5F5F5',
      '#EEEEEE',
      '#1C2024',
      '#111111',
      '#666666',
      'rounded-none',
      'z-[120]',
      'Giỏ hàng của bạn',
      'Tổng số tiền ước tính',
    ]) {
      assert.ok(
        cartDrawerSrc.includes(token),
        `YaMeCartDrawer.tsx must include YaMe Cart Drawer token ${token}`,
      );
    }

    for (const [name, src] of [
      ['app/gio-hang/page.tsx', cartPageSrc],
      ['CheckoutPageClient.tsx', checkoutSrc],
    ] as const) {
      assert.ok(
        src.includes('retail-freeship-progress'),
        `${name} must render retail-freeship-progress bar`,
      );
    }

    assert.ok(
      cartDrawerSrc.includes('PaginationBar'),
      'YaMeCartDrawer.tsx must paginate long cart lists with PaginationBar',
    );
    assert.ok(
      cartPageSrc.includes('PaginationBar'),
      'app/gio-hang/page.tsx must paginate cart lists with PaginationBar',
    );

    // Checkout 12-column balanced D2C grid & zero CSS Grid track blowout guards
    assert.equal(
      checkoutSrc.includes('lg:grid-cols-[1.28fr_0.92fr]'),
      false,
      'CheckoutPageClient.tsx must not use auto-min-content lg:grid-cols-[1.28fr_0.92fr]',
    );
    for (const requiredClass of [
      'max-w-[1280px]',
      'lg:grid-cols-12',
      'lg:col-span-7',
      'lg:col-span-5',
      'min-w-0',
      'line-clamp-2',
      'md:grid-cols-[260px_minmax(0,1fr)]',
      'data-testid="checkout-mobile-summary-bar"',
      'data-testid="checkout-submit-btn"',
      'id="checkout-step-1"',
      'id="checkout-step-2"',
      'id="checkout-step-3"',
    ]) {
      assert.ok(
        checkoutSrc.includes(requiredClass),
        `CheckoutPageClient.tsx must include ${requiredClass}`,
      );
    }
    assert.equal(
      (checkoutSrc.match(/data-testid="checkout-summary-vip-discount"/g) ?? [])
        .length,
      1,
      'CheckoutPageClient.tsx must render data-testid="checkout-summary-vip-discount" only once (in Order Summary)',
    );
    assert.equal(
      (checkoutSrc.match(/data-testid="checkout-summary-total"/g) ?? []).length,
      1,
      'CheckoutPageClient.tsx must keep a single canonical data-testid="checkout-summary-total"',
    );
    assert.equal(
      (checkoutSrc.match(/data-testid="retail-freeship-progress"/g) ?? [])
        .length,
      1,
      'CheckoutPageClient.tsx must keep a single canonical data-testid="retail-freeship-progress"',
    );
    assert.ok(
      paymentResultSrc.includes('sm:grid-cols-[190px_minmax(0,1fr)]') &&
        paymentResultSrc.includes('min-w-0'),
      'PaymentResultClient.tsx must lock minmax(0,1fr) + min-w-0 on SePay QR grid',
    );
  });

  it('verifies CustomerAccountClient 5-tier VIP card, 15% top perk, 365-day warranty badge & Auth TryVibe Fashion Store invariants unconditionally', () => {
    const accountSrc = readStorefrontFile(
      'src/components/CustomerAccountClient.tsx',
    );
    const authGateSrc = readStorefrontFile(
      'src/components/auth/AtelierAuthGateModal.tsx',
    );
    const authShellSrc = readStorefrontFile(
      'src/components/auth/AtelierAuthShell.tsx',
    );
    const socialAuthSrc = readStorefrontFile(
      'src/components/SocialOAuthButtons.tsx',
    );
    const loginPageSrc = readStorefrontFile('src/app/dang-nhap/page.tsx');
    const registerPageSrc = readStorefrontFile('src/app/dang-ky/page.tsx');
    const forgotPageSrc = readStorefrontFile('src/app/quen-mat-khau/page.tsx');
    const resetPageSrc = readStorefrontFile(
      'src/app/dat-lai-mat-khau/page.tsx',
    );

    for (const [name, src] of [
      ['CustomerAccountClient.tsx', accountSrc],
      ['AtelierAuthGateModal.tsx', authGateSrc],
      ['AtelierAuthShell.tsx', authShellSrc],
      ['SocialOAuthButtons.tsx', socialAuthSrc],
      ['dang-nhap/page.tsx', loginPageSrc],
      ['dang-ky/page.tsx', registerPageSrc],
      ['quen-mat-khau/page.tsx', forgotPageSrc],
      ['dat-lai-mat-khau/page.tsx', resetPageSrc],
    ] as const) {
      assertCleanMinimalistFile(name, src);
    }

    assert.ok(
      accountSrc.includes('vip-5-tier-card'),
      'CustomerAccountClient.tsx must render vip-5-tier-card',
    );
    for (const tier of ['MEMBER', 'SILVER', 'GOLD', 'PLATINUM', 'DIAMOND']) {
      assert.ok(
        accountSrc.includes(tier),
        `CustomerAccountClient.tsx must include VIP tier ${tier}`,
      );
    }
    assert.ok(
      accountSrc.includes('15%'),
      'CustomerAccountClient.tsx must highlight 15% top DIAMOND VIP perk',
    );
    assert.ok(
      accountSrc.includes('Bảo hành 365 ngày'),
      'CustomerAccountClient.tsx must display 365-day electronic warranty badge',
    );
    assert.ok(
      accountSrc.includes('PaginationBar'),
      'CustomerAccountClient.tsx must paginate account lists with PaginationBar',
    );
    for (const token of [
      '#FFFFFF',
      '#F6F6F5',
      '#E5E5E3',
      '#111111',
      '#666660',
    ]) {
      assert.ok(
        accountSrc.includes(token),
        `CustomerAccountClient.tsx must use Minimalist Retail token ${token}`,
      );
    }

    // Preserved TryVibe Fashion Store brand identity & callback sanitization across Auth modals/pages
    for (const [name, src] of [
      ['AtelierAuthGateModal.tsx', authGateSrc],
      ['AtelierAuthShell.tsx', authShellSrc],
      ['dang-nhap/page.tsx', loginPageSrc],
      ['dang-ky/page.tsx', registerPageSrc],
    ] as const) {
      assert.ok(
        src.includes('TryVibe Fashion Store'),
        `${name} must preserve TryVibe Fashion Store brand identity`,
      );
    }
    assert.ok(authGateSrc.includes('sanitizeCallbackPath'));
    assert.ok(socialAuthSrc.includes('sanitizeCallbackPath'));
    assert.equal(socialAuthSrc.includes('function sanitizeReturnTo'), false);
  });

  it('prevents revived cancelled items on digital receipts, rotates Checkout idempotency keys & locks payment redirects to HTTPS, blocks ?oauthError= phishing, and enforces mandatory PaginationBar compliance', async () => {
    const {
      computeActiveOrderItemLineTotalVnd,
      computeActiveOrderItemQty,
      filterActiveReceiptFallbackItems,
    } = await import('../features/orders/shipment-helpers');
    const {
      buildCheckoutCartItemsFingerprint,
      isAllowedExternalPaymentRedirectUrl,
      shouldRotateCheckoutIdempotencyKeyOnError,
    } = await import('../features/checkout/CheckoutPageClient');
    const { resolveSafeOAuthErrorMessageVi } = await import(
      '../components/auth/AtelierAuthShell'
    );
    const { buildStorefrontOAuthStartHref } = await import(
      '../components/SocialOAuthButtons'
    );
    const { default: createStorefrontNextConfig } = await import(
      '../../next.config'
    );

    // 1. Cancelled item filtering & active line subtotals
    const mixedOrderItems = [
      { skuCode: 'SKU-ACTIVE', qty: 3, cancelledQty: 1, unitPriceVnd: 250_000 },
      { skuCode: 'SKU-CANCELLED', qty: 2, cancelledQty: 2, unitPriceVnd: 490_000 },
    ];
    assert.equal(computeActiveOrderItemQty(mixedOrderItems[0]!), 2);
    assert.equal(computeActiveOrderItemLineTotalVnd(mixedOrderItems[0]!), 500_000);
    assert.equal(computeActiveOrderItemQty(mixedOrderItems[1]!), 0);
    assert.equal(computeActiveOrderItemLineTotalVnd(mixedOrderItems[1]!), 0);

    const activeFallback = filterActiveReceiptFallbackItems(
      mixedOrderItems,
      (it, activeQty) => ({
        skuCode: it.skuCode,
        qty: activeQty,
        lineTotalVnd: it.unitPriceVnd * activeQty,
      }),
    );
    assert.deepEqual(activeFallback, [
      { skuCode: 'SKU-ACTIVE', qty: 2, lineTotalVnd: 500_000 },
    ]);
    assert.deepEqual(
      filterActiveReceiptFallbackItems([mixedOrderItems[1]!], (it, q) => ({
        skuCode: it.skuCode,
        qty: q,
      })),
      [],
    );

    // 2. Checkout SKU:qty fingerprint, 4xx idempotency rotation & HTTPS redirect guard
    assert.notEqual(
      buildCheckoutCartItemsFingerprint([{ skuId: 'sku-a', qty: 1 }]),
      buildCheckoutCartItemsFingerprint([{ skuId: 'sku-b', qty: 1 }]),
    );
    assert.equal(
      buildCheckoutCartItemsFingerprint([
        { skuId: 'sku-b', qty: 1 },
        { skuId: 'sku-a', qty: 2 },
      ]),
      buildCheckoutCartItemsFingerprint([
        { skuId: 'sku-a', qty: 2 },
        { skuId: 'sku-b', qty: 1 },
      ]),
    );
    assert.equal(shouldRotateCheckoutIdempotencyKeyOnError(400), true);
    assert.equal(shouldRotateCheckoutIdempotencyKeyOnError(409), true);
    assert.equal(shouldRotateCheckoutIdempotencyKeyOnError(422), true);
    assert.equal(shouldRotateCheckoutIdempotencyKeyOnError(408), false);
    assert.equal(shouldRotateCheckoutIdempotencyKeyOnError(429), false);
    assert.equal(shouldRotateCheckoutIdempotencyKeyOnError(503), false);

    assert.equal(
      isAllowedExternalPaymentRedirectUrl('https://sandbox.vnpayment.vn/paymentv2/vpcpay.html?vnp_TxnRef=1'),
      true,
    );
    assert.equal(
      isAllowedExternalPaymentRedirectUrl('http://localhost:4007/mock-pay'),
      true,
    );
    assert.equal(
      isAllowedExternalPaymentRedirectUrl('http://evil.example.com/phish'),
      false,
    );
    assert.equal(
      isAllowedExternalPaymentRedirectUrl('javascript:alert(1)'),
      false,
    );

    // 3. Finite OAuth error lookup table (zero raw query reflection) + cross-OS OAuth start href
    const spoofText = 'Tài khoản bị khóa! Gọi ngay 1900-FAKE hoặc truy cập evil.vn';
    const safeMsg = resolveSafeOAuthErrorMessageVi(spoofText, null);
    assert.equal(safeMsg.includes('1900-FAKE'), false);
    assert.equal(safeMsg.includes('evil.vn'), false);
    assert.equal(
      resolveSafeOAuthErrorMessageVi(spoofText, 'UNKNOWN_SPOOF_CODE').includes(
        '1900-FAKE',
      ),
      false,
    );
    const rawIpGuidanceMsg = resolveSafeOAuthErrorMessageVi(
      null,
      'OAUTH_RAW_IP_ORIGIN_UNSUPPORTED',
    );
    assert.ok(rawIpGuidanceMsg.includes('IP nội bộ trần'));
    assert.ok(rawIpGuidanceMsg.includes('nip.io:3000'));
    assert.ok(
      resolveSafeOAuthErrorMessageVi(null, 'OAUTH_CANCELLED').includes(
        'hủy quá trình đăng nhập nhanh',
      ),
    );
    assert.ok(
      resolveSafeOAuthErrorMessageVi('OAUTH_STATE_INVALID', null).includes(
        'OAuth2 không hợp lệ',
      ),
    );

    const prevNextPublicBffUrl = process.env.NEXT_PUBLIC_BFF_URL;
    try {
      process.env.NEXT_PUBLIC_BFF_URL = 'http://localhost:4000';
      const tunnelStartHref = buildStorefrontOAuthStartHref(
        'google',
        '/tai-khoan',
        'https://win-3000.asse.devtunnels.ms',
      );
      assert.equal(
        tunnelStartHref,
        '/bff/v1/auth/oauth/google/start?portal=storefront&returnTo=%2Ftai-khoan&portalOrigin=https%3A%2F%2Fwin-3000.asse.devtunnels.ms',
      );
      assert.equal(tunnelStartHref.includes('localhost:4000'), false);

      const sanitizedStartHref = buildStorefrontOAuthStartHref(
        'google',
        '//evil.com/phish',
        'http://localhost:3000',
      );
      assert.equal(
        sanitizedStartHref,
        '/bff/v1/auth/oauth/google/start?portal=storefront&returnTo=%2Ftai-khoan&portalOrigin=http%3A%2F%2Flocalhost%3A3000',
      );
    } finally {
      if (prevNextPublicBffUrl === undefined) {
        delete process.env.NEXT_PUBLIC_BFF_URL;
      } else {
        process.env.NEXT_PUBLIC_BFF_URL = prevNextPublicBffUrl;
      }
    }

    const devConfig = createStorefrontNextConfig('phase-development-server');
    assert.ok(devConfig.allowedDevOrigins?.includes('*.nip.io'));
    assert.ok(devConfig.allowedDevOrigins?.includes('*.sslip.io'));

    const loginSrc = readStorefrontFile('src/app/dang-nhap/page.tsx');
    const registerSrc = readStorefrontFile('src/app/dang-ky/page.tsx');
    assert.ok(loginSrc.includes('resolveSafeOAuthErrorMessageVi'));
    assert.ok(registerSrc.includes('resolveSafeOAuthErrorMessageVi'));
    assert.equal(loginSrc.includes('return oauthError.trim()'), false);
    assert.equal(registerSrc.includes('oauthError?.trim() ||'), false);

    // 4. Mandatory TryVibe PaginationBar compliance across Storefront
    const rightLookSrc = readStorefrontFile(
      'src/features/model-styling/RightYourLookPanel.tsx',
    );
    const flatRackSrc = readStorefrontFile(
      'src/features/rack-3d/FlatRackFallback.tsx',
    );
    const taxDocsSrc = readStorefrontFile(
      'src/features/orders/OrderTaxDocumentsSection.tsx',
    );
    const lookupSrc = readStorefrontFile(
      'src/features/orders/OrderLookupClient.tsx',
    );
    const detailSrc = readStorefrontFile(
      'src/features/orders/OrderDetailClient.tsx',
    );
    const brandOverviewSrc = readStorefrontFile(
      'src/app/thuong-hieu/_components/YaMeBrandOverviewClient.tsx',
    );

    assert.ok(rightLookSrc.includes('testId="right-presets-pagination"'));
    assert.equal(rightLookSrc.includes('aria-label="Trang bộ mẫu trước"'), false);
    assert.ok(flatRackSrc.includes('testId="flat-rack-pagination"'));
    assert.ok(flatRackSrc.includes('pageSizeOptions={[12, 24, 48]}'));
    assert.ok(taxDocsSrc.includes('originalInvoicesPagination'));
    assert.equal(lookupSrc.includes('Math.max(1, it.qty -'), false);
    assert.equal(detailSrc.includes('Math.max(1, it.qty -'), false);
    assert.ok(lookupSrc.includes('trackingEventsPagination'));
    assert.ok(detailSrc.includes('trackingEventsPagination'));
    assert.ok(brandOverviewSrc.includes('resetDeps: [brand.id]'));
  });

  it('verifies Phase 4C shared image-binary-guard, sepay-payment-helpers, order timeline & contracts deduplication', async () => {
    const {
      detectImageMimeFromBytes,
      detectImageMimeFromFile,
      hasValidClientImageMagicBytes,
    } = await import('../lib/image-binary-guard');
    const {
      buildSePayQrUrl,
      formatPaymentProviderLabel,
      isSePayProviderName,
      resolveSePayBankDetails,
      resolveSePayQrCandidates,
    } = await import('../features/checkout/sepay-payment-helpers');
    const { ORDER_TIMELINE_STEPS, getOrderTimelineIndex } = await import(
      '../features/orders/shipment-helpers'
    );
    const { OrderStatus } = await import('@atelier/contracts');

    const jpegHeader = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    ]);
    const pngHeader = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const webpHeader = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    ]);
    const svgSpoof = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');

    assert.equal(detectImageMimeFromBytes(jpegHeader), 'image/jpeg');
    assert.equal(detectImageMimeFromBytes(pngHeader), 'image/png');
    assert.equal(detectImageMimeFromBytes(webpHeader), 'image/webp');
    assert.equal(detectImageMimeFromBytes(svgSpoof), null);
    assert.equal(await detectImageMimeFromFile(new Blob([webpHeader])), 'image/webp');
    assert.equal(await hasValidClientImageMagicBytes(new Blob([jpegHeader])), true);
    assert.equal(await hasValidClientImageMagicBytes(new Blob([svgSpoof])), false);

    const bank = resolveSePayBankDetails({
      bankName: 'Ngân hàng Quân đội (Chi nhánh Sài Gòn)',
      bankCode: 'mb',
      bankBin: '970422',
      accountNo: '0987654321',
      accountName: 'tryvibe fashion store',
    });
    assert.equal(bank.bankShortName, 'Ngân hàng Quân đội');
    assert.equal(bank.bankSubtitle, 'Chi nhánh Sài Gòn');
    assert.equal(bank.bankDisplay, 'Ngân hàng Quân đội (MB · 970422)');
    assert.equal(bank.accountName, 'TRYVIBE FASHION STORE');

    const qrUrl = buildSePayQrUrl({
      accountNo: bank.accountNo,
      bankCode: bank.bankCode,
      amountVnd: 549_000,
      transferContent: 'TRYVIBE ORD2026',
    });
    assert.ok(qrUrl.startsWith('https://qr.sepay.vn/img?'));
    assert.ok(qrUrl.includes('amount=549000'));
    assert.equal(
      resolveSePayQrCandidates({ qrDataUrl: 'data:image/png;base64,AAA' } as never, bank, 549_000, 'TRYVIBE').length,
      2,
    );
    assert.equal(isSePayProviderName('vietqr'), true);
    assert.equal(isSePayProviderName('VNPAY'), false);
    assert.ok(formatPaymentProviderLabel('MOMO').includes('MoMo'));

    assert.equal(ORDER_TIMELINE_STEPS.length, 6);
    assert.equal(getOrderTimelineIndex(OrderStatus.COMPLETED), 5);
    assert.equal(getOrderTimelineIndex(OrderStatus.CANCELLED), -1);
  });

  it('verifies Phase D <1s Storefront realtime sync across OrderLookupClient, CustomerAccountClient, OrderTaxDocumentsSection, late-payment alerts & 60s Agency Profile TTL', async () => {
    const lookupSrc = readStorefrontFile(
      'src/features/orders/OrderLookupClient.tsx',
    );
    const detailSrc = readStorefrontFile(
      'src/features/orders/OrderDetailClient.tsx',
    );
    const taxDocsSrc = readStorefrontFile(
      'src/features/orders/OrderTaxDocumentsSection.tsx',
    );
    const accountSrc = readStorefrontFile(
      'src/components/CustomerAccountClient.tsx',
    );
    const checkoutSrc = readStorefrontFile(
      'src/features/checkout/CheckoutPageClient.tsx',
    );
    const showcaseStateSrc = readStorefrontFile(
      'src/features/home/dual-zone-showcase-state.ts',
    );
    const agencyHookSrc = readStorefrontFile(
      'src/hooks/usePublicAgencyProfile.ts',
    );

    // GAP-08: Zero fake stock floors
    assert.equal(
      showcaseStateSrc.includes('Math.max(promotedPool.length, 12)'),
      false,
    );
    assert.equal(
      showcaseStateSrc.includes('Math.max(inStockCount, slide.promotedProducts.length)'),
      false,
    );

    // GAP-09 & GAP-10: OrderLookupClient + CustomerAccountClient use createStorefrontSocket (never raw io) + visibilitychange
    for (const [name, src] of [
      ['OrderLookupClient.tsx', lookupSrc],
      ['CustomerAccountClient.tsx', accountSrc],
      ['OrderDetailClient.tsx', detailSrc],
    ] as const) {
      assert.equal(
        /\bimport\s*\{[^}]*\bio\b[^}]*\}\s*from\s*['"]socket\.io-client['"]/.test(
          src,
        ),
        false,
        `${name} must never import raw io from socket.io-client`,
      );
      assert.ok(
        src.includes('createStorefrontSocket('),
        `${name} must use createStorefrontSocket(...)`,
      );
      assert.ok(
        src.includes("emit('order:subscribe'"),
        `${name} must subscribe to order:<orderCode> rooms`,
      );
      assert.ok(
        src.includes('visibilitychange'),
        `${name} must refresh on tab visibilitychange`,
      );
    }

    // GAP-14: CustomerAccountClient syncs fresh loyaltyTier back into stored session
    assert.ok(
      accountSrc.includes('setStoredSession({ ...current, user: nextUser })') &&
        accountSrc.includes('loyaltyRes.data?.currentTier'),
      'CustomerAccountClient.tsx must sync fresh loyaltyTier into stored session',
    );

    // GAP-11: OrderTaxDocumentsSection re-fetches on orderStatus, paidAt & refreshTrigger
    assert.ok(
      taxDocsSrc.includes(
        '[fetchDocuments, orderStatus, paidAt, refreshTrigger]',
      ),
      'OrderTaxDocumentsSection.tsx must re-fetch receipts & VAT E-Invoices on orderStatus/paidAt/refreshTrigger changes',
    );
    assert.ok(detailSrc.includes('refreshTrigger={taxDocsRefreshTick}'));
    assert.ok(lookupSrc.includes('refreshTrigger={taxDocsRefreshTick}'));

    // GAP-12: Late VietQR payment alert listener on Checkout + OrderDetail + OrderLookup
    for (const [name, src] of [
      ['CheckoutPageClient.tsx', checkoutSrc],
      ['OrderDetailClient.tsx', detailSrc],
      ['OrderLookupClient.tsx', lookupSrc],
    ] as const) {
      assert.ok(
        src.includes("socket.on('payment:late-alert'"),
        `${name} must listen for payment:late-alert realtime events`,
      );
    }

    // GAP-16: 60_000ms TTL + visibilitychange refresh on usePublicAgencyProfile
    assert.ok(agencyHookSrc.includes('PUBLIC_AGENCY_PROFILE_TTL_MS = 60_000'));
    assert.ok(agencyHookSrc.includes('visibilitychange'));

    const {
      PUBLIC_AGENCY_PROFILE_TTL_MS,
      fetchPublicAgencyProfileOnce,
      isCachedAgencyProfileFresh,
      resetPublicAgencyProfileCacheForTest,
    } = await import('../hooks/usePublicAgencyProfile');

    assert.equal(PUBLIC_AGENCY_PROFILE_TTL_MS, 60_000);
    resetPublicAgencyProfileCacheForTest();
    assert.equal(isCachedAgencyProfileFresh(), false);

    const origFetch = globalThis.fetch;
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          agencyDisplayName: `TryVibe Fashion Store v${fetchCount}`,
          sellerLegalName: 'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
          sellerTaxCode: '0109998888',
          sellerAddress: '28 Tràng Tiền, Hoàn Kiếm, Hà Nội',
          hotlinePhone: `1900000${fetchCount}`,
          billingEmail: 'cskh@tryvibe.vn',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const first = await fetchPublicAgencyProfileOnce();
      assert.equal(fetchCount, 1);
      assert.equal(first.hotlinePhone, '19000001');
      assert.equal(isCachedAgencyProfileFresh(Date.now()), true);

      // Within 60s TTL -> served from cache
      const cached = await fetchPublicAgencyProfileOnce();
      assert.equal(fetchCount, 1);
      assert.equal(cached.hotlinePhone, '19000001');

      // Past 60s TTL -> marked stale
      assert.equal(
        isCachedAgencyProfileFresh(Date.now() + PUBLIC_AGENCY_PROFILE_TTL_MS + 1),
        false,
      );

      // Forced refresh -> fetches updated hotline
      const refreshed = await fetchPublicAgencyProfileOnce({ force: true });
      assert.equal(fetchCount, 2);
      assert.equal(refreshed.hotlinePhone, '19000002');
    } finally {
      globalThis.fetch = origFetch;
      resetPublicAgencyProfileCacheForTest();
    }
  });

  it('verifies Phase E 365-day WARRANTY_REPAIR customer/guest RMA, live /cua-hang showroom merge & PDP visibilitychange Flash Sale clear', async () => {
    const orderDetailSrc = readStorefrontFile(
      'src/features/orders/OrderDetailClient.tsx',
    );
    const orderLookupSrc = readStorefrontFile(
      'src/features/orders/OrderLookupClient.tsx',
    );
    const storesSrc = readStorefrontFile(
      'src/app/cua-hang/YaMeStoresClient.tsx',
    );
    const pdpSrc = readStorefrontFile(
      'src/components/ProductDetailClient.tsx',
    );

    // 1. OrderDetailClient 365-day WARRANTY_REPAIR option + days 15-365 auto-switch
    assert.ok(orderDetailSrc.includes('RmaType.WARRANTY_REPAIR'));
    assert.ok(orderDetailSrc.includes("testId: 'rma-type-warranty-repair'"));
    assert.ok(orderDetailSrc.includes('Bảo hành sửa chữa 365 ngày'));
    assert.ok(orderDetailSrc.includes('RmaReasonCode.LOI_SAN_XUAT'));

    // 2. OrderLookupClient Guest RMA list + POST /bff/v1/storefront/orders/lookup/rma + no misleading login-only ORD-EX copy
    assert.ok(orderLookupSrc.includes('data-testid="lookup-rmas-section"'));
    assert.ok(orderLookupSrc.includes('data-testid="lookup-guest-rma-section"'));
    assert.ok(orderLookupSrc.includes("'/bff/v1/storefront/orders/lookup/rma'"));
    assert.ok(orderLookupSrc.includes('RmaType.WARRANTY_REPAIR'));
    assert.equal(orderLookupSrc.includes('Đăng nhập mở chi tiết'), false);

    // 3. YaMeStoresClient live public showrooms fetch + visibilitychange + PaginationBar + runtime merge/hide check
    assert.ok(storesSrc.includes("'/bff/v1/storefront/o2o/showrooms'"));
    assert.ok(storesSrc.includes('visibilitychange'));
    assert.ok(storesSrc.includes('testId="stores-directory-pagination"'));

    const { mergeLiveShowroomsWithFallback } = await import(
      '../app/cua-hang/YaMeStoresClient'
    );
    const mergedStores = mergeLiveShowroomsWithFallback(
      [
        {
          warehouseCode: 'SR-HCM-SVH',
          warehouseName: 'TryVibe Flagship Sư Vạn Hạnh (Mới)',
          isPublicShowroom: true,
          isActive: true,
          provinceCity: 'TP. Hồ Chí Minh',
          districtName: 'Quận 10',
          streetAddress: '772 Sư Vạn Hạnh, Quận 10',
          openingHoursVi: '09:00 – 22:30 hằng ngày',
          hotline: '028 9999 8888',
          supports2hDelivery: true,
        },
        {
          warehouseCode: 'SR-HCM-NTR',
          isPublicShowroom: false,
          isActive: true,
        },
      ],
      [
        {
          code: 'SR-HCM-SVH',
          name: 'TryVibe Flagship Sư Vạn Hạnh',
          provinceCity: 'TP. Hồ Chí Minh',
          districtName: 'Quận 10',
          streetAddress: '770F Sư Vạn Hạnh',
          latitude: 10.7758,
          longitude: 106.6679,
          openingHoursVi: '08:30 – 22:00 hằng ngày',
          hotline: '028 7307 1441',
          googleMapsUrl: 'https://maps.google.com/?q=10.7758,106.6679',
          highlightsVi: 'Flagship',
        },
        {
          code: 'SR-HCM-NTR',
          name: 'TryVibe Nguyễn Trãi',
          provinceCity: 'TP. Hồ Chí Minh',
          districtName: 'Quận 1',
          streetAddress: '138 Nguyễn Trãi',
          latitude: 10.7702,
          longitude: 106.6914,
          openingHoursVi: '08:30 – 22:00 hằng ngày',
          hotline: '028 7307 1442',
          googleMapsUrl: 'https://maps.google.com/?q=10.7702,106.6914',
          highlightsVi: 'Quận 1',
        },
      ],
    );
    assert.equal(mergedStores.length, 1);
    assert.equal(mergedStores[0]?.code, 'SR-HCM-SVH');
    assert.equal(mergedStores[0]?.streetAddress, '772 Sư Vạn Hạnh, Quận 10');
    assert.equal(mergedStores[0]?.openingHoursVi, '09:00 – 22:30 hằng ngày');
    assert.equal(mergedStores[0]?.hotline, '028 9999 8888');

    // 4. ProductDetailClient visibilitychange re-sync & unconditional setFlashSales(parsed) even when empty
    assert.ok(pdpSrc.includes('syncLiveAvailabilityAndFlashSales'));
    assert.ok(pdpSrc.includes('visibilitychange'));
    assert.equal(pdpSrc.includes('if (parsed.length > 0) setFlashSales(parsed)'), false);
    assert.ok(pdpSrc.includes('setFlashSales(parsed)'));
  });

  it('verifies 1-tap mobile email order view (EMAIL_VERIFIED without login, ORDER_NOT_FOUND 404, INLINE_VERIFY_REQUIRED fallback & returnTo CTA)', async () => {
    const {
      adaptLookupPayloadToOrderView,
      buildEmailOrderLoginReturnPath,
      resolveOrderDetailViewFlow,
    } = await import('../features/orders/order-access-flow');

    const orderDetailSrc = readStorefrontFile(
      'src/features/orders/OrderDetailClient.tsx',
    );
    const orderPageSrc = readStorefrontFile(
      'src/app/don-hang/[code]/page.tsx',
    );
    const accountSrc = readStorefrontFile(
      'src/components/CustomerAccountClient.tsx',
    );

    assert.ok(orderPageSrc.includes('emailAccessToken={pickFirstParam(query.t)}'));
    assert.ok(orderDetailSrc.includes('data-testid="email-order-login-cta"'));
    assert.ok(orderDetailSrc.includes('data-testid="inline-order-verify-form"'));
    assert.ok(orderDetailSrc.includes('data-testid="order-not-found-card"'));
    assert.ok(orderDetailSrc.includes("'email-verified-order-view'"));
    assert.ok(accountSrc.includes("router.replace(`/don-hang/${encodeURIComponent(requestedOrder)}`)"));

    assert.equal(
      buildEmailOrderLoginReturnPath('TX-20264190F3', 'review', null),
      '/don-hang/TX-20264190F3?action=review',
    );

    // 1. Branch B: Unauthenticated iPhone Gmail click with valid ?t= token -> EMAIL_VERIFIED (0 401!)
    const emailVerified = await resolveOrderDetailViewFlow({
      orderCode: 'TX-20264190F3',
      emailAccessToken: 'm9x1.0123456789abcdef0123456789abcdef',
      hasAccessToken: false,
      fetchOwnerOrder: async () => {
        throw new Error('Should not call owner endpoint when no accessToken');
      },
      fetchOwnerRmas: async () => ({
        ok: true,
        status: 200,
        data: [],
        error: null,
        headers: null,
      }),
      fetchEmailOrder: async (code, token) => {
        assert.equal(code, 'TX-20264190F3');
        assert.equal(token, 'm9x1.0123456789abcdef0123456789abcdef');
        return {
          ok: true,
          status: 200,
          error: null,
          headers: null,
          data: {
            orderCode: 'TX-20264190F3',
            status: 'DELIVERED',
            paymentMethod: 'COD',
            shippingMethod: 'GHN',
            maskedRecipientName: 'Lê *** Bảo',
            maskedPhone: '090***121',
            maskedEmail: 'le***@gmail.com',
            maskedAddress: '*** Sư Vạn Hạnh, Quận 10, TP. Hồ Chí Minh',
            subtotalVnd: 585_000,
            discountVnd: 29_250,
            shippingFeeVnd: 0,
            totalAmountVnd: 555_750,
            createdAt: '2026-12-28T08:00:00.000Z',
            updatedAt: '2026-12-29T09:00:00.000Z',
            deliveredAt: '2026-12-29T09:00:00.000Z',
            items: [
              {
                productName: 'Áo Sơ Mi Oxford Tay Dài',
                colorName: 'Trắng Sứ',
                sizeCode: 'M',
                skuCode: 'AT-AOSOMI-M',
                imageUrl: 'http://127.0.0.1:9000/atelier-public/seed/so-mi.webp',
                qty: 1,
                unitPriceVnd: 585_000,
              },
            ],
            shipments: [
              {
                id: 'sh-1',
                carrier: 'GHN',
                trackingCode: 'GHN998877',
                status: 'DELIVERED',
                warehouseLabel: 'WH-HCM-01',
                trackingEvents: [],
                updatedAt: '2026-12-29T09:00:00.000Z',
              },
            ],
            rmas: [],
          },
        };
      },
    });
    assert.equal(emailVerified.mode, 'EMAIL_VERIFIED');
    assert.equal(emailVerified.order?.orderCode, 'TX-20264190F3');
    assert.equal(
      emailVerified.order?.items[0]?.imageUrl,
      '/storage/atelier-public/seed/so-mi.webp',
    );
    assert.equal(emailVerified.order?.totalAmountVnd, 555_750);

    // 2. Branch D: Non-existent order code (e.g. TX-VERIFY-A1) -> ORDER_NOT_FOUND
    const notFound = await resolveOrderDetailViewFlow({
      orderCode: 'TX-VERIFY-A1',
      emailAccessToken: null,
      hasAccessToken: false,
      fetchOwnerOrder: async () => ({
        ok: false,
        status: 401,
        data: null,
        error: null,
        headers: null,
      }),
      fetchOwnerRmas: async () => ({
        ok: true,
        status: 200,
        data: [],
        error: null,
        headers: null,
      }),
      fetchEmailOrder: async () => ({
        ok: false,
        status: 404,
        data: null,
        error: { code: 'NOT_FOUND', message: 'Không tìm thấy đơn hàng #TX-VERIFY-A1' },
        headers: null,
      }),
    });
    assert.equal(notFound.mode, 'ORDER_NOT_FOUND');
    assert.equal(notFound.order, null);
    assert.ok(notFound.messageVi?.includes('TX-VERIFY-A1'));

    // 3. Branch C: Existing order without token / expired token (403) -> INLINE_VERIFY_REQUIRED
    const inlineRequired = await resolveOrderDetailViewFlow({
      orderCode: 'TX-20264190F3',
      emailAccessToken: 'expired.0000',
      hasAccessToken: false,
      fetchOwnerOrder: async () => ({
        ok: false,
        status: 401,
        data: null,
        error: null,
        headers: null,
      }),
      fetchOwnerRmas: async () => ({
        ok: true,
        status: 200,
        data: [],
        error: null,
        headers: null,
      }),
      fetchEmailOrder: async () => ({
        ok: false,
        status: 403,
        data: null,
        error: { code: 'FORBIDDEN', message: 'Liên kết đã hết hạn.' },
        headers: null,
      }),
    });
    assert.equal(inlineRequired.mode, 'INLINE_VERIFY_REQUIRED');
    assert.equal(inlineRequired.tokenExpiredOrInvalid, true);

    const adaptedRma = adaptLookupPayloadToOrderView({
      orderCode: 'TX-20264190F3',
      items: [],
      shipments: [],
      rmas: [{ rmaCode: 'RMA-001', rmaType: 'SIZE_EXCHANGE', status: 'RMA_APPROVED' }],
    });
    assert.equal(adaptedRma.rmas.length, 1);
    assert.equal(adaptedRma.rmas[0]?.rmaCode, 'RMA-001');

    // Mobile 390px iPhone CSS Grid safety + pure Vietnamese warehouse/tracking copy (#673)
    assert.ok(orderDetailSrc.includes('className="min-w-0 space-y-8"'));
    assert.ok(orderDetailSrc.includes('className="min-w-0 space-y-6"'));
    assert.ok(
      orderDetailSrc.includes(
        'className="min-w-0 max-w-full flex-1 truncate sm:max-w-[380px]"',
      ),
    );
    assert.equal(orderDetailSrc.includes('({shipment.warehouseCode})'), false);
    assert.equal(formatWarehouseLabel('CENTRAL_WH'), 'Kho Trung Tâm');
    assert.equal(formatWarehouseLabel('CENTRAL_WAREHOUSE'), 'Kho Trung Tâm');
    assert.equal(formatWarehouseLabel('HN_FLAGSHIP'), 'Showroom Hà Nội');
    assert.equal(
      formatWarehouseLabel('HCM_THAO_DIEN'),
      'Showroom Thảo Điền TP.HCM',
    );
    assert.equal(
      ORDER_CHANNEL_LABELS_VI[OrderChannel.STOREFRONT],
      'Đặt trực tuyến · Website',
    );
    assert.equal(
      ORDER_CHANNEL_LABELS_VI[OrderChannel.SHOWROOM_POS],
      'Mua tại cửa hàng',
    );
    assert.equal(
      sanitizeCustomerTrackingTextVi(
        'Đã bàn giao đơn vị vận chuyển GHN từ kho CENTRAL_WH',
      ),
      'Đã bàn giao đơn vị vận chuyển GHN từ Kho Trung Tâm',
    );
    assert.equal(
      sanitizeCustomerTrackingTextVi(
        'Đã bàn giao đơn vị vận chuyển GHN từ kho CENTRAL_WAREHOUSE (SANDBOX_LOCAL)',
      ),
      'Đã bàn giao đơn vị vận chuyển GHN từ Kho Trung Tâm',
    );

    const pwaBannerSrc = readStorefrontFile(
      'src/components/pwa/PwaInstallBanner.tsx',
    );
    assert.ok(pwaBannerSrc.includes("'/don-hang'"));
    assert.ok(pwaBannerSrc.includes("'/tra-cuu-don-hang'"));
    assert.ok(pwaBannerSrc.includes("'/thanh-toan'"));
  });
});
