'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  asRecord,
  encodeIsoQrMatrix,
  numberToVietnameseDongWords,
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  ReceiptType,
  type BuyerVatInfo,
  type OrderDTO,
  type PaymentReceiptDTO,
  type PaymentReceiptLineItem,
  type PublicReceiptVerifyResponse,
} from '@atelier/contracts';
import { useScrollLock } from '@atelier/motion-kit';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { FORMAT_VND } from '@/lib/catalog-data';

export { encodeIsoQrMatrix };

// ============================================================================
// 1. Pure TryVibe Receipt Domain & Formatting Helpers
// ============================================================================

export function formatVietnameseDongWordsWithPeriod(amountVnd: number): string {
  const safeAmount = Math.abs(Math.round(Number.isFinite(amountVnd) ? amountVnd : 0));
  const raw = numberToVietnameseDongWords(safeAmount).trim();
  if (!raw) return 'Không đồng.';
  const capitalized = `${raw.charAt(0).toUpperCase()}${raw.slice(1)}`;
  return capitalized.endsWith('.') ? capitalized : `${capitalized}.`;
}

export function deriveReceiptVerificationShortCode(
  hmacOrToken: string | null | undefined,
  receiptNumber: string,
  paidAtIso?: string | null,
): string {
  const yearMatch = /BL-(\d{4})-(\d{1,8})/i.exec(receiptNumber);
  const parsedYear = yearMatch?.[1]
    ? Number(yearMatch[1])
    : paidAtIso && Number.isFinite(Date.parse(paidAtIso))
      ? new Date(paidAtIso).getUTCFullYear()
      : 2026;
  const seqDigits = (yearMatch?.[2] ?? receiptNumber.replace(/\D/g, '')).slice(-4).padStart(4, '0');
  const rawToken = (hmacOrToken ?? '').trim();
  const dotIdx = rawToken.indexOf('.');
  const sigPart = (dotIdx >= 0 ? rawToken.slice(dotIdx + 1) : rawToken)
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();

  const blockA = `${seqDigits}${sigPart.slice(0, 1) || 'A'}`.slice(0, 5);
  const blockB = (sigPart.slice(1, 5) || sigPart.slice(0, 4) || 'DF82').padEnd(4, '0');
  return `TV-HMAC-${blockA}-${blockB}-${parsedYear}`;
}

export function shouldShowCorporateBuyerRows(input: {
  hasCorporateBuyer?: boolean | null;
  buyerCompanyName?: string | null;
  buyerTaxCode?: string | null;
}): boolean {
  const company = (input.buyerCompanyName ?? '').trim();
  const taxCode = (input.buyerTaxCode ?? '').trim();
  if (company.length > 0 || taxCode.length > 0) {
    return true;
  }
  return input.hasCorporateBuyer === true && (company.length > 0 || taxCode.length > 0);
}

export function formatReceiptPaymentMethodVi(method: string | null | undefined): string {
  const upper = (method ?? '').trim().toUpperCase();
  switch (upper) {
    case PaymentMethod.VIETQR:
    case 'SEPAY':
    case 'BANK_TRANSFER':
      return 'Chuyển khoản VietQR (Bank Transfer)';
    case PaymentMethod.COD:
      return 'Thanh toán khi nhận hàng (COD)';
    case PaymentMethod.VNPAY:
      return 'Cổng thanh toán VNPay (ATM / QR)';
    case PaymentMethod.MOMO:
      return 'Ví điện tử MoMo';
    case 'PAYOS':
      return 'Chuyển khoản nhanh PayOS (VietQR)';
    case 'POS_CARD':
      return 'Thẻ ngân hàng tại quầy (POS Card)';
    case 'CASH':
    case 'POS_CASH':
      return 'Tiền mặt tại quầy (POS Cash)';
    default:
      return upper || 'Giao dịch điện tử';
  }
}

export function formatReceiptDateTimeVi(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  try {
    const dt = new Date(parsed);
    const parts = new Intl.DateTimeFormat('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZone: 'Asia/Ho_Chi_Minh',
    }).formatToParts(dt);
    const map: Record<string, string> = {};
    for (const p of parts) {
      map[p.type] = p.value;
    }
    if (map.day && map.month && map.year && map.hour && map.minute && map.second) {
      return `${map.day}/${map.month}/${map.year} - ${map.hour}:${map.minute}:${map.second}`;
    }
  } catch {
    // Fallback below
  }
  return new Date(parsed).toLocaleString('vi-VN');
}

export interface TryVibeReceiptTotalsInput {
  amountVnd: number;
  subtotalVnd?: number | null;
  discountVnd?: number | null;
  comboDiscountVnd?: number | null;
  voucherDiscountVnd?: number | null;
  loyaltyDiscountVnd?: number | null;
  shippingFeeVnd?: number | null;
  subtotalBeforeVatVnd?: number | null;
  vatRatePct?: number | null;
  vatAmountVnd?: number | null;
  items?: ReadonlyArray<{ lineTotalVnd: number }>;
}

export interface TryVibeReceiptTotalsView {
  grossItemsSubtotalVnd: number;
  discountTotalVnd: number;
  shippingFeeVnd: number;
  vatRatePct: number;
  netBeforeVatVnd: number;
  vatAmountVnd: number;
  grandTotalVnd: number;
  discrepancyVnd: number;
  amountInWordsVi: string;
}

/**
 * Decomposes VAT backwards from the actual paid/refunded amount so that:
 *   1. `netBeforeVatVnd + vatAmountVnd === grandTotalVnd === amountVnd` (0₫ discrepancy!)
 *   2. `grossItemsSubtotalVnd - discountTotalVnd + shippingFeeVnd === grandTotalVnd`
 */
export function computeTryVibeReceiptTotals(
  input: TryVibeReceiptTotalsInput,
): TryVibeReceiptTotalsView {
  const paidAmountVnd = Math.max(0, Math.round(Math.abs(input.amountVnd || 0)));
  const vatRatePct =
    typeof input.vatRatePct === 'number' &&
    Number.isFinite(input.vatRatePct) &&
    input.vatRatePct >= 0 &&
    input.vatRatePct <= 20
      ? input.vatRatePct
      : 8;

  const shippingFeeVnd = Math.max(0, Math.round(input.shippingFeeVnd ?? 0));
  const itemizedDiscount =
    Math.max(0, Math.round(input.comboDiscountVnd ?? 0)) +
    Math.max(0, Math.round(input.voucherDiscountVnd ?? 0)) +
    Math.max(0, Math.round(input.loyaltyDiscountVnd ?? 0));
  const explicitDiscount = Math.max(
    0,
    Math.round(input.discountVnd ?? itemizedDiscount),
  );

  const sumLineItems = (input.items ?? []).reduce(
    (acc, item) => acc + Math.max(0, Math.round(Math.abs(item.lineTotalVnd || 0))),
    0,
  );
  const candidateGross =
    typeof input.subtotalVnd === 'number' && input.subtotalVnd > 0
      ? Math.round(input.subtotalVnd)
      : sumLineItems > 0
        ? sumLineItems
        : paidAmountVnd;

  // Ensure gross - discount + shipping reconciles cleanly with paidAmountVnd
  let grossItemsSubtotalVnd = candidateGross;
  let discountTotalVnd = explicitDiscount;
  const rawMerchNet = grossItemsSubtotalVnd - discountTotalVnd + shippingFeeVnd;
  if (rawMerchNet !== paidAmountVnd) {
    if (grossItemsSubtotalVnd + shippingFeeVnd >= paidAmountVnd) {
      discountTotalVnd = grossItemsSubtotalVnd + shippingFeeVnd - paidAmountVnd;
    } else {
      grossItemsSubtotalVnd = Math.max(0, paidAmountVnd - shippingFeeVnd + discountTotalVnd);
    }
  }

  let netBeforeVatVnd: number;
  let vatAmountVnd: number;
  if (
    typeof input.subtotalBeforeVatVnd === 'number' &&
    typeof input.vatAmountVnd === 'number' &&
    Math.round(input.subtotalBeforeVatVnd) + Math.round(input.vatAmountVnd) ===
      paidAmountVnd
  ) {
    netBeforeVatVnd = Math.round(input.subtotalBeforeVatVnd);
    vatAmountVnd = Math.round(input.vatAmountVnd);
  } else if (vatRatePct === 0) {
    netBeforeVatVnd = paidAmountVnd;
    vatAmountVnd = 0;
  } else {
    netBeforeVatVnd = Math.round(paidAmountVnd / (1 + vatRatePct / 100));
    vatAmountVnd = paidAmountVnd - netBeforeVatVnd;
  }

  return {
    grossItemsSubtotalVnd,
    discountTotalVnd,
    shippingFeeVnd,
    vatRatePct,
    netBeforeVatVnd,
    vatAmountVnd,
    grandTotalVnd: paidAmountVnd,
    discrepancyVnd: paidAmountVnd - (netBeforeVatVnd + vatAmountVnd),
    amountInWordsVi: formatVietnameseDongWordsWithPeriod(paidAmountVnd),
  };
}

/**
 * Determines whether an order in Purchase History has an issued soft receipt:
 * - True for paid Online / POS orders and DELIVERED / COMPLETED / paidAt COD orders.
 * - False for unpaid orders and UNCOLLECTED COD orders (CONFIRMED / PACKING / SHIPPED without paidAt).
 */
export function orderHasIssuedSoftReceipt(
  order: Pick<OrderDTO, 'status' | 'paymentMethod' | 'paidAt'> & {
    orderChannel?: string | null;
    hasReceipt?: boolean | null;
    receiptCount?: number | null;
  },
): boolean {
  if (typeof order.receiptCount === 'number') {
    return order.receiptCount > 0;
  }
  if (typeof order.hasReceipt === 'boolean') {
    return order.hasReceipt;
  }

  if (
    order.status === OrderStatus.PENDING_RESERVATION ||
    order.status === OrderStatus.AWAITING_PAYMENT ||
    order.status === OrderStatus.FAILED_OUT_OF_STOCK
  ) {
    return false;
  }

  const hasPaidTimestamp =
    typeof order.paidAt === 'string' && order.paidAt.trim().length > 0;

  if (order.status === OrderStatus.CANCELLED) {
    return hasPaidTimestamp;
  }

  const methodUpper = (order.paymentMethod ?? '').trim().toUpperCase();
  if (methodUpper === PaymentMethod.COD) {
    // Uncollected COD while CONFIRMED / PACKING / SHIPPED has 0 receipts!
    return (
      hasPaidTimestamp ||
      order.status === OrderStatus.DELIVERED ||
      order.status === OrderStatus.COMPLETED
    );
  }

  // Online (VIETQR / VNPAY / MOMO / PAYOS) or POS orders in CONFIRMED+ or with paidAt
  return (
    hasPaidTimestamp ||
    order.orderChannel === OrderChannel.SHOWROOM_POS ||
    order.orderChannel === 'POS' ||
    order.status === OrderStatus.CONFIRMED ||
    order.status === OrderStatus.PACKING ||
    order.status === OrderStatus.SHIPPED ||
    order.status === OrderStatus.DELIVERED ||
    order.status === OrderStatus.COMPLETED ||
    order.status === OrderStatus.LATE_PAYMENT_NEEDS_REFUND
  );
}

// ============================================================================
// 3. View Model & Builders (Supports PaymentReceiptDTO & PublicReceiptVerifyResponse)
// ============================================================================

export interface TryVibeReceiptLineView {
  lineNo: number;
  skuCode: string;
  description: string;
  variantMeta: string | null;
  unit: string;
  qty: number;
  unitPriceVnd: number;
  lineTotalVnd: number;
}

export interface TryVibeReceiptViewModel {
  receiptId?: string;
  receiptNumber: string;
  receiptType: ReceiptType;
  parentReceiptNumber: string | null;
  orderCode: string;
  paidAtIso: string;
  paymentMethod: string;
  sellerName: string;
  sellerTaxCode: string;
  sellerAddress: string;
  buyerName: string;
  buyerPhone: string;
  buyerAddress: string;
  buyerEmail: string | null;
  hasCorporateBuyer: boolean;
  buyerCompanyName: string | null;
  buyerTaxCode: string | null;
  cashierDisplayName: string;
  verificationShortCode: string;
  verifyUrl: string;
  items: TryVibeReceiptLineView[];
  totals: TryVibeReceiptTotalsView;
  amountInWordsVi: string;
  isMaskedPublicView?: boolean;
}

type ExtendedReceiptDto = PaymentReceiptDTO & {
  parentReceiptNumber?: string | null;
  orderChannel?: string | null;
  cashierDisplayName?: string | null;
  verificationShortCode?: string | null;
  hasCorporateBuyer?: boolean | null;
  buyerCompanyName?: string | null;
  buyerTaxCode?: string | null;
  subtotalBeforeVatVnd?: number | null;
  vatRatePct?: number | null;
  vatAmountVnd?: number | null;
  discountVnd?: number | null;
  comboDiscountVnd?: number | null;
  voucherDiscountVnd?: number | null;
  loyaltyDiscountVnd?: number | null;
  shippingFeeVnd?: number | null;
};

function pickStr(...candidates: unknown[]): string | null {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) {
      return c.trim();
    }
  }
  return null;
}

function pickNum(...candidates: unknown[]): number | null {
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) {
      return c;
    }
  }
  return null;
}

function mapRawLineItems(rawItems: unknown): TryVibeReceiptLineView[] {
  if (!Array.isArray(rawItems)) return [];
  return rawItems
    .map((entry, idx): TryVibeReceiptLineView | null => {
      const rec = asRecord(entry) ?? {};
      const productName =
        pickStr(rec.productName, rec.itemName, rec.name, rec.title) ?? null;
      if (!productName) return null;
      const colorName = pickStr(rec.colorName, rec.color);
      const sizeCode = pickStr(rec.sizeCode, rec.size);
      const variantParts = [
        colorName,
        sizeCode ? (sizeCode.toLowerCase().startsWith('size') ? sizeCode : `Size ${sizeCode}`) : null,
      ].filter(Boolean);
      const qty = Math.max(1, Math.round(Number(rec.qty ?? rec.quantity ?? 1) || 1));
      const unitPriceVnd = Math.max(
        0,
        Math.round(Number(rec.unitPriceVnd ?? rec.unitPrice ?? 0) || 0),
      );
      const lineTotalVnd = Math.max(
        0,
        Math.round(
          Number(rec.lineTotalVnd ?? rec.lineTotal ?? unitPriceVnd * qty) || 0,
        ),
      );
      return {
        lineNo: idx + 1,
        skuCode: pickStr(rec.skuCode, rec.sku) ?? `TV-SKU-${String(idx + 1).padStart(2, '0')}`,
        description: productName,
        variantMeta: variantParts.length > 0 ? variantParts.join(' · ') : null,
        unit: pickStr(rec.unit, rec.uom) ?? 'Chiếc',
        qty,
        unitPriceVnd,
        lineTotalVnd,
      };
    })
    .filter((x): x is TryVibeReceiptLineView => x !== null);
}

export function buildTryVibeReceiptViewModelFromDto(
  receipt: ExtendedReceiptDto,
  fallback?: {
    buyerName?: string | null;
    buyerPhone?: string | null;
    buyerEmail?: string | null;
    buyerAddress?: string | null;
    buyerVatInfo?: BuyerVatInfo | null;
    parentReceiptNumber?: string | null;
    originUrl?: string | null;
    fallbackItems?: ReadonlyArray<PaymentReceiptLineItem>;
    subtotalVnd?: number | null;
    discountVnd?: number | null;
    shippingFeeVnd?: number | null;
  },
): TryVibeReceiptViewModel {
  const snap = asRecord(receipt.snapshot) ?? {};
  const snapVat = asRecord(snap.buyerVatInfo) ?? {};
  const origin =
    fallback?.originUrl ||
    (typeof window !== 'undefined' ? window.location.origin : 'https://www.tryvibefashion.vn');

  const verifyUrl =
    pickStr(receipt.publicVerifyUrl, snap.verifyUrl, snap.publicVerifyUrl) ??
    `${origin.replace(/\/+$/, '')}/bien-lai/${encodeURIComponent(receipt.publicVerifyToken)}`;

  const buyerCompanyName = pickStr(
    receipt.buyerCompanyName,
    snap.buyerCompanyName,
    snapVat.companyName,
    fallback?.buyerVatInfo?.companyName,
  );
  const buyerTaxCode = pickStr(
    receipt.buyerTaxCode,
    snap.buyerTaxCode,
    snapVat.taxCode,
    fallback?.buyerVatInfo?.taxCode,
  );
  const hasCorporateBuyer = shouldShowCorporateBuyerRows({
    hasCorporateBuyer:
      receipt.hasCorporateBuyer ??
      (typeof snap.hasCorporateBuyer === 'boolean' ? snap.hasCorporateBuyer : null),
    buyerCompanyName,
    buyerTaxCode,
  });

  const itemsFromSnap = mapRawLineItems(snap.items);
  const items =
    itemsFromSnap.length > 0
      ? itemsFromSnap
      : mapRawLineItems(fallback?.fallbackItems ?? []);

  const totals = computeTryVibeReceiptTotals({
    amountVnd: receipt.amountVnd,
    subtotalVnd: pickNum(snap.subtotalVnd, fallback?.subtotalVnd),
    discountVnd: pickNum(receipt.discountVnd, snap.discountVnd, fallback?.discountVnd),
    comboDiscountVnd: pickNum(receipt.comboDiscountVnd, snap.comboDiscountVnd),
    voucherDiscountVnd: pickNum(receipt.voucherDiscountVnd, snap.voucherDiscountVnd),
    loyaltyDiscountVnd: pickNum(receipt.loyaltyDiscountVnd, snap.loyaltyDiscountVnd),
    shippingFeeVnd: pickNum(receipt.shippingFeeVnd, snap.shippingFeeVnd, fallback?.shippingFeeVnd),
    subtotalBeforeVatVnd: pickNum(receipt.subtotalBeforeVatVnd, snap.subtotalBeforeVatVnd),
    vatRatePct: pickNum(receipt.vatRatePct, snap.vatRatePct),
    vatAmountVnd: pickNum(receipt.vatAmountVnd, snap.vatAmountVnd),
    items,
  });

  const orderChannel = pickStr(receipt.orderChannel, snap.orderChannel) ?? 'STOREFRONT';
  const cashierDisplayName =
    pickStr(receipt.cashierDisplayName, snap.cashierDisplayName) ??
    (orderChannel.toUpperCase() === 'POS' ||
    orderChannel.toUpperCase() === OrderChannel.SHOWROOM_POS
      ? 'Thu ngân Cửa hàng TryVibe'
      : 'Hệ thống TryVibe Online');

  const verificationShortCode =
    pickStr(receipt.verificationShortCode, snap.verificationShortCode) ??
    deriveReceiptVerificationShortCode(
      receipt.hmacSignature || receipt.publicVerifyToken,
      receipt.receiptNumber,
      receipt.paidAt,
    );

  return {
    receiptId: receipt.id,
    receiptNumber: receipt.receiptNumber,
    receiptType: receipt.receiptType,
    parentReceiptNumber: pickStr(
      receipt.parentReceiptNumber,
      snap.parentReceiptNumber,
      fallback?.parentReceiptNumber,
    ),
    orderCode: receipt.orderCode,
    paidAtIso: receipt.paidAt || receipt.createdAt,
    paymentMethod: receipt.paymentMethod,
    sellerName:
      pickStr(snap.sellerLegalName, snap.sellerName) ??
      'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
    sellerTaxCode: pickStr(snap.sellerTaxCode) ?? '0109998888',
    sellerAddress:
      pickStr(snap.sellerAddress) ??
      '28 Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, TP. Hà Nội',
    buyerName:
      pickStr(
        snap.buyerName,
        snap.recipientName,
        snap.maskedBuyerName,
        fallback?.buyerName,
      ) ?? 'Khách hàng TryVibe Fashion Store',
    buyerPhone:
      pickStr(
        snap.buyerPhone,
        snap.recipientPhone,
        snap.buyerPhoneMasked,
        snap.maskedPhone,
        fallback?.buyerPhone,
      ) ?? '—',
    buyerAddress:
      pickStr(
        snap.shippingAddress,
        snap.buyerAddress,
        snap.maskedAddress,
        fallback?.buyerAddress,
      ) ?? 'Giao dịch trực tuyến tại TryVibe Fashion Store',
    buyerEmail: pickStr(
      snap.buyerEmail,
      snapVat.invoiceEmail,
      snap.maskedEmail,
      fallback?.buyerEmail,
    ),
    hasCorporateBuyer,
    buyerCompanyName,
    buyerTaxCode,
    cashierDisplayName,
    verificationShortCode,
    verifyUrl,
    items,
    totals,
    amountInWordsVi:
      pickStr(receipt.amountInWordsVi, snap.amountInWordsVi)
        ? (() => {
            const raw = pickStr(receipt.amountInWordsVi, snap.amountInWordsVi)!;
            return raw.endsWith('.') ? raw : `${raw}.`;
          })()
        : totals.amountInWordsVi,
  };
}

export function buildTryVibeReceiptViewModelFromPublicVerify(
  verify: PublicReceiptVerifyResponse & {
    parentReceiptNumber?: string | null;
    cashierDisplayName?: string | null;
    verificationShortCode?: string | null;
    hasCorporateBuyer?: boolean | null;
    buyerCompanyName?: string | null;
    buyerTaxCode?: string | null;
    subtotalBeforeVatVnd?: number | null;
    vatRatePct?: number | null;
    vatAmountVnd?: number | null;
  },
  token: string,
  originUrl?: string,
): TryVibeReceiptViewModel {
  const origin =
    originUrl ||
    (typeof window !== 'undefined' ? window.location.origin : 'https://www.tryvibefashion.vn');
  const verifyUrl = `${origin.replace(/\/+$/, '')}/bien-lai/${encodeURIComponent(token.trim())}`;

  const buyerCompanyName = pickStr(verify.buyerCompanyName);
  const buyerTaxCode = pickStr(verify.buyerTaxCode);
  const hasCorporateBuyer = shouldShowCorporateBuyerRows({
    hasCorporateBuyer: verify.hasCorporateBuyer,
    buyerCompanyName,
    buyerTaxCode,
  });

  const items = mapRawLineItems(verify.items ?? []);
  const totals = computeTryVibeReceiptTotals({
    amountVnd: verify.amountVnd,
    subtotalVnd: verify.subtotalVnd,
    discountVnd: verify.discountVnd,
    shippingFeeVnd: verify.shippingFeeVnd,
    subtotalBeforeVatVnd: verify.subtotalBeforeVatVnd,
    vatRatePct: verify.vatRatePct,
    vatAmountVnd: verify.vatAmountVnd,
    items,
  });

  return {
    receiptId: verify.receiptId,
    receiptNumber: verify.receiptNumber,
    receiptType: verify.receiptType,
    parentReceiptNumber: pickStr(verify.parentReceiptNumber),
    orderCode: verify.orderCode,
    paidAtIso: verify.paidAt,
    paymentMethod: verify.paymentMethod,
    sellerName: verify.sellerName || 'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
    sellerTaxCode: verify.sellerTaxCode || '0109998888',
    sellerAddress:
      verify.sellerAddress ||
      '28 Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, TP. Hà Nội',
    buyerName: verify.maskedBuyerName || 'Khách hàng TryVibe Fashion Store',
    buyerPhone: verify.maskedPhone || '—',
    buyerAddress: verify.maskedAddress || 'Đã ẩn số nhà bảo mật trên trang tra cứu QR',
    buyerEmail: verify.maskedEmail ?? null,
    hasCorporateBuyer,
    buyerCompanyName,
    buyerTaxCode,
    cashierDisplayName:
      pickStr(verify.cashierDisplayName) ?? 'Hệ thống TryVibe Online',
    verificationShortCode:
      pickStr(verify.verificationShortCode) ??
      deriveReceiptVerificationShortCode(
        verify.hmacFingerprint || token,
        verify.receiptNumber,
        verify.paidAt,
      ),
    verifyUrl,
    items,
    totals,
    amountInWordsVi: verify.amountInWordsVi
      ? verify.amountInWordsVi.endsWith('.')
        ? verify.amountInWordsVi
        : `${verify.amountInWordsVi}.`
      : totals.amountInWordsVi,
    isMaskedPublicView: true,
  };
}

// ============================================================================
// 4. Crisp Vector SVG Components (QR Code & Official Circular Red Stamp)
// ============================================================================

function TryVibeIsoQrSvg({
  value,
  sizePx = 104,
}: {
  value: string;
  sizePx?: number;
}) {
  const qr = useMemo(() => encodeIsoQrMatrix(value), [value]);
  const quietZone = 4;
  const totalModules = qr.size + quietZone * 2;

  return (
    <svg
      viewBox={`0 0 ${totalModules} ${totalModules}`}
      width={sizePx}
      height={sizePx}
      role="img"
      aria-label={`Mã QR xác thực biên lai ${value}`}
      data-testid="tryvibe-receipt-qr-svg"
      shapeRendering="crispEdges"
      className="shrink-0 rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] p-1"
    >
      <rect width={totalModules} height={totalModules} fill="#FFFFFF" />
      {qr.modules.map((row, r) =>
        row.map((dark, c) =>
          dark ? (
            <rect
              key={`${r}-${c}`}
              x={c + quietZone}
              y={r + quietZone}
              width={1}
              height={1}
              fill="#111111"
            />
          ) : null,
        ),
      )}
    </svg>
  );
}

function TryVibeElectronicRedStampSvg({
  isRefund,
}: {
  isRefund: boolean;
}) {
  const centerLabel = isRefund ? 'ĐÃ HOÀN TIỀN' : 'ĐÃ THU TIỀN';
  const subLabel = isRefund ? 'REFUNDED' : 'PAID IN FULL';

  return (
    <svg
      viewBox="0 0 140 140"
      width={108}
      height={108}
      role="img"
      aria-label={`Dấu mộc điện tử TryVibe Fashion Store ${centerLabel}`}
      data-testid="tryvibe-receipt-red-stamp-svg"
      className="-rotate-6 select-none drop-shadow-xs"
    >
      <defs>
        <path
          id="tv-stamp-top-arc"
          d="M 21,70 A 49,49 0 1,1 119,70"
        />
        <path
          id="tv-stamp-bottom-arc"
          d="M 119,70 A 49,49 0 1,1 21,70"
        />
      </defs>
      <circle
        cx="70"
        cy="70"
        r="62"
        fill="#C81E1E"
        fillOpacity="0.04"
        stroke="#C81E1E"
        strokeWidth="2.6"
      />
      <circle
        cx="70"
        cy="70"
        r="57"
        fill="none"
        stroke="#C81E1E"
        strokeWidth="0.9"
        strokeDasharray="3 2"
      />
      <circle
        cx="70"
        cy="70"
        r="39"
        fill="none"
        stroke="#C81E1E"
        strokeWidth="1.3"
      />
      <text
        fill="#C81E1E"
        fontSize="7.4"
        fontWeight="700"
        letterSpacing="1.1"
      >
        <textPath href="#tv-stamp-top-arc" startOffset="50%" textAnchor="middle">
          TRYVIBE FASHION STORE
        </textPath>
      </text>
      <text
        fill="#C81E1E"
        fontSize="6.8"
        fontWeight="700"
        letterSpacing="1.1"
      >
        <textPath href="#tv-stamp-bottom-arc" startOffset="50%" textAnchor="middle">
          ★ CHỨNG TỪ ĐIỆN TỬ ★
        </textPath>
      </text>
      <rect
        x="18"
        y="56"
        width="104"
        height="28"
        rx="4"
        fill="#FFFFFF"
        stroke="#C81E1E"
        strokeWidth="1.6"
      />
      <text
        x="70"
        y="69"
        textAnchor="middle"
        fill="#C81E1E"
        fontSize="10.2"
        fontWeight="800"
        letterSpacing="0.6"
      >
        {centerLabel}
      </text>
      <text
        x="70"
        y="79.5"
        textAnchor="middle"
        fill="#991B1B"
        fontSize="6.4"
        fontWeight="700"
        letterSpacing="1.2"
      >
        {subLabel}
      </text>
    </svg>
  );
}

// ============================================================================
// 5. Branded TryVibe Receipt Sheet Component (Responsive + A4 Print-Ready)
// ============================================================================

export interface TryVibeReceiptDocumentViewProps {
  receipt: TryVibeReceiptViewModel;
  printableId?: string;
}

export interface ReceiptModalFitInput {
  viewportWidth: number;
  viewportHeight: number;
  sheetWidth: number;
  sheetHeight: number;
  paddingX?: number;
  paddingY?: number;
  minScale?: number;
}

export interface ReceiptModalFitResult {
  scale: number;
  scaledWidth: number;
  scaledHeight: number;
  shouldScale: boolean;
}

/**
 * Computes a deterministic fit-to-viewport scale so the entire TryVibe receipt
 * (header logo -> items -> totals -> QR -> red stamp -> footer) fits cleanly
 * inside the modal without requiring browser zoom-out.
 */
export function computeReceiptModalFitScale(
  input: ReceiptModalFitInput,
): ReceiptModalFitResult {
  const padX = input.paddingX ?? 24;
  const padY = input.paddingY ?? 20;
  const minScale = input.minScale ?? 0.45;
  const availW = Math.max(0, input.viewportWidth - padX);
  const availH = Math.max(0, input.viewportHeight - padY);
  const sheetW = Math.max(0, input.sheetWidth);
  const sheetH = Math.max(0, input.sheetHeight);

  if (availW <= 0 || availH <= 0 || sheetW <= 0 || sheetH <= 0) {
    return {
      scale: 1,
      scaledWidth: Math.round(sheetW),
      scaledHeight: Math.round(sheetH),
      shouldScale: false,
    };
  }

  const rawScale = Math.min(1, availW / sheetW, availH / sheetH);
  const clampedScale = Math.min(1, Math.max(minScale, rawScale));
  const roundedScale = Math.round(clampedScale * 1000) / 1000;
  const shouldScale = roundedScale < 0.995;

  return {
    scale: shouldScale ? roundedScale : 1,
    scaledWidth: Math.ceil(sheetW * (shouldScale ? roundedScale : 1)),
    scaledHeight: Math.ceil(sheetH * (shouldScale ? roundedScale : 1)),
    shouldScale,
  };
}

export function TryVibeReceiptDocumentView({
  receipt,
  printableId = 'tryvibe-receipt-printable-sheet',
}: TryVibeReceiptDocumentViewProps) {
  const isRefund = receipt.receiptType === ReceiptType.REFUND_VOUCHER;
  const isCod =
    receipt.receiptType === ReceiptType.COD_COLLECTED ||
    receipt.paymentMethod.trim().toUpperCase() === PaymentMethod.COD;

  const statusText = isRefund
    ? 'ĐÃ HOÀN TIỀN / REFUNDED [✓]'
    : isCod
      ? 'ĐÃ THU TIỀN COD / PAID [✓]'
      : 'ĐÃ THANH TOÁN / PAID [✓]';

  const itemsRef = useRef<HTMLDivElement | null>(null);
  const itemsPagination = usePagination(receipt.items, {
    initialPageSize: 10,
    resetDeps: [receipt.receiptNumber],
  });

  return (
    <article
      id={printableId}
      data-testid="tryvibe-receipt-document-view"
      className="mx-auto w-full max-w-[860px] rounded-xl border border-[#111111] bg-[#FFFFFF] p-2 text-[#111111] shadow-sm sm:p-3 print:max-w-none print:rounded-none print:border-[#111111] print:bg-[#FFFFFF] print:shadow-none"
    >
      {/* Inner Hairline Frame */}
      <div className="rounded-lg border border-[#E5E5E3] px-3.5 py-3.5 sm:px-5 sm:py-4">
        {/* Top Brand & Legal Header */}
        <header className="flex flex-col justify-between gap-3.5 border-b border-[#111111] pb-3.5 md:flex-row md:items-start">
          {/* Top-Left: Monochrome TV Monogram + TRYVIBE FASHION STORE */}
          <div className="flex items-center gap-3">
            <div
              aria-hidden="true"
              className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-[#111111] text-[#FFFFFF]"
            >
              <span className="text-xl font-bold tracking-tight text-[#FFFFFF]">
                TV
              </span>
            </div>
            <div>
              <p className="text-xl font-bold tracking-[0.06em] text-[#111111] sm:text-2xl">
                TRYVIBE FASHION STORE
              </p>
              <p className="mt-0.5 text-[9.5px] font-semibold uppercase tracking-[0.18em] text-[#666660]">
                MINIMALIST RETAIL &amp; ELECTRONIC RECEIPT SYSTEM
              </p>
            </div>
          </div>

          {/* Top-Right: Legal Company Info & Receipt Identification */}
          <div className="text-left text-[10.5px] leading-snug text-[#111111] md:max-w-[385px] md:text-right">
            <p className="text-[11.5px] font-bold uppercase tracking-[0.04em] text-[#111111]">
              {receipt.sellerName}
            </p>
            <p className="mt-0.5 text-[#666660]">Trụ sở: {receipt.sellerAddress}</p>
            <p className="text-[10px] text-[#666660]">
              Hotline: 1900 6868 | Website: www.tryvibefashion.vn | Email: billing@tryvibefashion.vn
            </p>

            <div className="mt-2 inline-block rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-1.5 text-left md:text-right">
              <p className="whitespace-nowrap font-mono text-[10px] tabular-nums">
                <span className="text-[#666660]">Mã số thuế (Tax Code):</span>{' '}
                <strong className="text-[#111111]">{receipt.sellerTaxCode}</strong>
              </p>
              <p className="whitespace-nowrap font-mono text-[10px] tabular-nums">
                <span className="text-[#666660]">Mã đơn hàng (Order No):</span>{' '}
                <strong className="text-[#111111]">{receipt.orderCode}</strong>
              </p>
              <p className="whitespace-nowrap font-mono text-[10px] tabular-nums">
                <span className="text-[#666660]">Số biên lai (Receipt No):</span>{' '}
                <strong className="text-[#111111]">{receipt.receiptNumber}</strong>
              </p>
              <p className="whitespace-nowrap font-mono text-[10px] tabular-nums">
                <span className="text-[#666660]">Ngày thanh toán (Date):</span>{' '}
                <strong className="text-[#111111]">
                  {formatReceiptDateTimeVi(receipt.paidAtIso)}
                </strong>
              </p>
              {isRefund && receipt.parentReceiptNumber ? (
                <p
                  data-testid="tryvibe-receipt-parent-ref"
                  className="whitespace-nowrap font-mono text-[10px] tabular-nums text-[#C81E1E]"
                >
                  <span>Tham chiếu biên lai gốc:</span>{' '}
                  <strong>{receipt.parentReceiptNumber}</strong>
                </p>
              ) : null}
            </div>
          </div>
        </header>

        {/* Title Block */}
        <div className="py-3 text-center">
          <h2 className="text-xl font-bold uppercase tracking-[0.04em] text-[#111111] sm:text-2xl">
            {isRefund
              ? 'BIÊN LAI HOÀN TIỀN & ĐIỀU CHỈNH GIAO DỊCH'
              : 'BIÊN LAI BÁN HÀNG & CHỨNG TỪ THANH TOÁN'}
          </h2>
          <p className="mt-0.5 text-[11px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
            {isRefund
              ? 'REFUND RECEIPT & VOUCHER'
              : 'SALES RECEIPT & PAYMENT VOUCHER'}
          </p>
          <p className="mt-0.5 text-[10.5px] text-[#666660]">
            {isRefund
              ? 'Chứng từ xác nhận hoàn tiền giao dịch chính thức tại hệ thống TryVibe Fashion Store'
              : 'Chứng từ xác nhận thanh toán đơn hàng & đề nghị xuất Hóa đơn điện tử khi có yêu cầu'}
          </p>
        </div>

        {/* Customer Information Box */}
        <section
          aria-label="Thông tin khách hàng"
          className="overflow-hidden rounded-lg border border-[#E5E5E3] bg-[#FFFFFF]"
        >
          <div className="border-b border-[#E5E5E3] bg-[#F6F6F5] px-3.5 py-1.5 text-[11px] font-bold uppercase tracking-[0.08em] text-[#111111]">
            THÔNG TIN KHÁCH HÀNG / CUSTOMER INFORMATION
          </div>

          <div className="divide-y divide-[#E5E5E3] text-[11.5px]">
            <div className="grid grid-cols-1 divide-y divide-[#E5E5E3] sm:grid-cols-2 sm:divide-x sm:divide-y-0">
              <div className="flex items-baseline justify-between gap-3 px-3.5 py-1.5">
                <span className="shrink-0 font-semibold text-[#666660]">
                  Khách hàng <span className="font-normal text-[10px]">(Customer)</span>
                </span>
                <span
                  title={receipt.buyerName}
                  className="max-w-[240px] truncate text-right font-semibold text-[#111111]"
                >
                  {receipt.buyerName}
                </span>
              </div>
              <div className="flex items-baseline justify-between gap-3 px-3.5 py-1.5">
                <span className="shrink-0 font-semibold text-[#666660]">
                  Số điện thoại <span className="font-normal text-[10px]">(Phone)</span>
                </span>
                <span
                  data-testid="tryvibe-receipt-buyer-phone"
                  className="whitespace-nowrap font-mono font-semibold tabular-nums text-[#111111]"
                >
                  {receipt.buyerPhone}
                </span>
              </div>
            </div>

            <div className="flex flex-col gap-0.5 px-3.5 py-1.5 sm:flex-row sm:items-baseline sm:justify-between">
              <span className="shrink-0 font-semibold text-[#666660]">
                Địa chỉ <span className="font-normal text-[10px]">(Address)</span>
              </span>
              <span
                data-testid="tryvibe-receipt-buyer-address"
                title={receipt.buyerAddress}
                className="max-w-[540px] truncate text-[#111111] sm:text-right"
              >
                {receipt.buyerAddress}
              </span>
            </div>

            {/* Auto-hidden Corporate / MST Rows when retail buyer did not declare corporate info */}
            {receipt.hasCorporateBuyer ? (
              <>
                <div
                  data-testid="tryvibe-receipt-corporate-company-row"
                  className="flex flex-col gap-0.5 px-3.5 py-1.5 sm:flex-row sm:items-baseline sm:justify-between"
                >
                  <span className="shrink-0 font-semibold text-[#666660]">
                    Đơn vị <span className="font-normal text-[10px]">(Company)</span>
                  </span>
                  <span
                    title={receipt.buyerCompanyName ?? ''}
                    className="max-w-[540px] truncate font-semibold text-[#111111] sm:text-right"
                  >
                    {receipt.buyerCompanyName || '—'}
                  </span>
                </div>
                <div
                  data-testid="tryvibe-receipt-corporate-mst-row"
                  className="grid grid-cols-1 divide-y divide-[#E5E5E3] sm:grid-cols-2 sm:divide-x sm:divide-y-0"
                >
                  <div className="flex items-baseline justify-between gap-3 px-3.5 py-1.5">
                    <span className="shrink-0 font-semibold text-[#666660]">
                      Mã số thuế <span className="font-normal text-[10px]">(Tax Code)</span>
                    </span>
                    <span className="whitespace-nowrap font-mono font-semibold tabular-nums text-[#111111]">
                      {receipt.buyerTaxCode || '—'}
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between gap-3 px-3.5 py-1.5">
                    <span className="shrink-0 font-semibold text-[#666660]">
                      Email chứng từ <span className="font-normal text-[10px]">(Email)</span>
                    </span>
                    <span
                      title={receipt.buyerEmail ?? ''}
                      className="max-w-[230px] truncate font-mono text-[10.5px] text-[#111111]"
                    >
                      {receipt.buyerEmail || '—'}
                    </span>
                  </div>
                </div>
              </>
            ) : receipt.buyerEmail ? (
              <div className="flex items-baseline justify-between gap-3 px-3.5 py-1.5">
                <span className="shrink-0 font-semibold text-[#666660]">
                  Email nhận chứng từ <span className="font-normal text-[10px]">(Email)</span>
                </span>
                <span
                  title={receipt.buyerEmail}
                  className="max-w-[320px] truncate font-mono text-[10.5px] text-[#111111]"
                >
                  {receipt.buyerEmail}
                </span>
              </div>
            ) : null}

            <div className="grid grid-cols-1 divide-y divide-[#E5E5E3] sm:grid-cols-2 sm:divide-x sm:divide-y-0">
              <div className="flex items-center justify-between gap-3 px-3.5 py-1.5">
                <span className="shrink-0 leading-tight font-semibold text-[#666660]">
                  Hình thức thanh toán
                  <span className="block text-[9.5px] font-normal text-[#666660]">
                    (Payment Method)
                  </span>
                </span>
                <span className="min-w-0 text-right font-medium leading-snug text-[#111111]">
                  {formatReceiptPaymentMethodVi(receipt.paymentMethod)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 px-3.5 py-1.5">
                <span className="shrink-0 leading-tight font-semibold text-[#666660]">
                  Trạng thái
                  <span className="block text-[9.5px] font-normal text-[#666660]">
                    (Status)
                  </span>
                </span>
                <span
                  data-testid="tryvibe-receipt-status-pill"
                  className={`whitespace-nowrap rounded-lg border px-2.5 py-0.5 font-mono text-[10px] font-bold tabular-nums ${
                    isRefund
                      ? 'border-amber-500/60 bg-amber-50 text-amber-950'
                      : 'border-[#15803D]/35 bg-[#F0FDF4] text-[#15803D]'
                  }`}
                >
                  {statusText}
                </span>
              </div>
            </div>
          </div>
        </section>

        {/* Item Details Table */}
        <section
          ref={itemsRef}
          aria-label="Chi tiết đơn hàng"
          className="mt-3.5 scroll-mt-24 overflow-hidden rounded-lg border border-[#E5E5E3]"
        >
          <div className="border-b border-[#E5E5E3] bg-[#F6F6F5] px-3.5 py-1.5 text-[11px] font-bold uppercase tracking-[0.08em] text-[#111111]">
            CHI TIẾT ĐƠN HÀNG / ITEM DETAILS
          </div>

          <div className="overflow-x-auto w-full">
            <table className="w-full border-collapse text-left text-[11.5px]">
              <thead>
                <tr className="border-b border-[#E5E5E3] bg-[#F6F6F5] text-[10.5px] font-semibold text-[#111111]">
                  <th className="w-10 whitespace-nowrap border-r border-[#E5E5E3] px-2 py-1.5 text-center">
                    STT
                  </th>
                  <th className="whitespace-nowrap border-r border-[#E5E5E3] px-2.5 py-1.5">
                    Mã SKU
                    <span className="block text-[9px] font-normal text-[#666660]">
                      (SKU Code)
                    </span>
                  </th>
                  <th className="min-w-[170px] border-r border-[#E5E5E3] px-2.5 py-1.5">
                    Tên sản phẩm / Dịch vụ
                    <span className="block text-[9px] font-normal text-[#666660]">
                      (Description)
                    </span>
                  </th>
                  <th className="w-12 whitespace-nowrap border-r border-[#E5E5E3] px-2 py-1.5 text-center">
                    ĐVT
                  </th>
                  <th className="w-10 whitespace-nowrap border-r border-[#E5E5E3] px-2 py-1.5 text-center">
                    SL
                  </th>
                  <th className="whitespace-nowrap border-r border-[#E5E5E3] px-2.5 py-1.5 text-right">
                    Đơn giá
                    <span className="block text-[9px] font-normal text-[#666660]">
                      (Unit Price)
                    </span>
                  </th>
                  <th className="whitespace-nowrap px-2.5 py-1.5 text-right">
                    Thành tiền
                    <span className="block text-[9px] font-normal text-[#666660]">
                      (Amount)
                    </span>
                  </th>
                </tr>
              </thead>

              {receipt.items.length === 0 ? (
                <tbody>
                  <tr>
                    <td
                      colSpan={7}
                      className="px-3.5 py-3 text-center text-xs text-[#666660]"
                    >
                      Giao dịch thanh toán theo đơn hàng #{receipt.orderCode}
                    </td>
                  </tr>
                </tbody>
              ) : (
                <>
                  {/* Screen paginated body */}
                  <tbody
                    className={
                      itemsPagination.totalPages > 1
                        ? 'divide-y divide-[#E5E5E3] print:hidden'
                        : 'divide-y divide-[#E5E5E3]'
                    }
                  >
                    {itemsPagination.pageItems.map((item) => {
                      const fullDesc = item.variantMeta
                        ? `${item.description} (${item.variantMeta})`
                        : item.description;
                      return (
                        <tr key={`scr-${item.lineNo}-${item.skuCode}`}>
                          <td className="whitespace-nowrap border-r border-[#E5E5E3] px-2 py-2 text-center font-mono tabular-nums text-[#666660]">
                            {String(item.lineNo).padStart(2, '0')}
                          </td>
                          <td className="whitespace-nowrap border-r border-[#E5E5E3] px-2.5 py-2 font-mono text-[10.5px] font-medium tabular-nums text-[#111111]">
                            {item.skuCode}
                          </td>
                          <td className="border-r border-[#E5E5E3] px-2.5 py-2">
                            <p
                              title={fullDesc}
                              className="max-w-[260px] line-clamp-2 font-medium leading-snug text-[#111111]"
                            >
                              {item.description}
                            </p>
                            {item.variantMeta ? (
                              <p
                                title={item.variantMeta}
                                className="max-w-[260px] truncate text-[10px] text-[#666660]"
                              >
                                {item.variantMeta}
                              </p>
                            ) : null}
                          </td>
                          <td className="whitespace-nowrap border-r border-[#E5E5E3] px-2 py-2 text-center text-[#666660]">
                            {item.unit}
                          </td>
                          <td className="whitespace-nowrap border-r border-[#E5E5E3] px-2 py-2 text-center font-mono font-semibold tabular-nums">
                            {item.qty}
                          </td>
                          <td className="whitespace-nowrap border-r border-[#E5E5E3] px-2.5 py-2 text-right font-mono tabular-nums">
                            {FORMAT_VND(item.unitPriceVnd)}
                          </td>
                          <td className="whitespace-nowrap px-2.5 py-2 text-right font-mono font-semibold tabular-nums text-[#111111]">
                            {FORMAT_VND(item.lineTotalVnd)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>

                  {/* Full print-only body when items span > 1 page */}
                  {itemsPagination.totalPages > 1 ? (
                    <tbody className="hidden divide-y divide-[#E5E5E3] print:table-row-group">
                      {receipt.items.map((item) => (
                        <tr key={`prt-${item.lineNo}-${item.skuCode}`}>
                          <td className="whitespace-nowrap border-r border-[#E5E5E3] px-3 py-2 text-center font-mono tabular-nums">
                            {String(item.lineNo).padStart(2, '0')}
                          </td>
                          <td className="whitespace-nowrap border-r border-[#E5E5E3] px-3 py-2 font-mono text-[11px] tabular-nums">
                            {item.skuCode}
                          </td>
                          <td className="border-r border-[#E5E5E3] px-3.5 py-2">
                            <span className="font-medium">{item.description}</span>
                            {item.variantMeta ? ` (${item.variantMeta})` : ''}
                          </td>
                          <td className="whitespace-nowrap border-r border-[#E5E5E3] px-3 py-2 text-center">
                            {item.unit}
                          </td>
                          <td className="whitespace-nowrap border-r border-[#E5E5E3] px-3 py-2 text-center font-mono tabular-nums">
                            {item.qty}
                          </td>
                          <td className="whitespace-nowrap border-r border-[#E5E5E3] px-3 py-2 text-right font-mono tabular-nums">
                            {FORMAT_VND(item.unitPriceVnd)}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-2 text-right font-mono font-semibold tabular-nums">
                            {FORMAT_VND(item.lineTotalVnd)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  ) : null}
                </>
              )}
            </table>
          </div>

          {receipt.items.length > 10 ? (
            <div className="border-t border-[#E5E5E3] bg-[#FFFFFF] px-3 py-1.5 print:hidden">
              <PaginationBar
                page={itemsPagination.page}
                totalPages={itemsPagination.totalPages}
                totalItems={itemsPagination.totalItems}
                pageSize={itemsPagination.pageSize}
                pageSizeOptions={[10, 20, 50]}
                itemLabel="dòng hàng"
                compact
                scrollTargetRef={itemsRef}
                ariaLabel="Phân trang chi tiết mặt hàng trên biên lai"
                onPageChange={itemsPagination.setPage}
                onPageSizeChange={itemsPagination.setPageSize}
              />
            </div>
          ) : null}
        </section>

        {/* Payment Summary Box (Zero-Discrepancy VAT Decomposition) */}
        <div className="mt-3.5 flex justify-end">
          <section
            aria-label="Tổng hợp thanh toán"
            className="w-full max-w-md overflow-hidden rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] text-[11.5px]"
          >
            <div className="border-b border-[#E5E5E3] bg-[#F6F6F5] px-3.5 py-1.5 text-[11px] font-bold uppercase tracking-[0.08em] text-[#111111]">
              TỔNG HỢP THANH TOÁN / PAYMENT SUMMARY
            </div>

            <div className="divide-y divide-[#E5E5E3]">
              <div className="flex items-center justify-between gap-3 px-3.5 py-1.5">
                <span className="text-[#666660]">Cộng tiền hàng (Subtotal)</span>
                <span className="whitespace-nowrap font-mono font-medium tabular-nums text-[#111111]">
                  {FORMAT_VND(receipt.totals.grossItemsSubtotalVnd)}
                </span>
              </div>

              {receipt.totals.discountTotalVnd > 0 ? (
                <div className="flex items-center justify-between gap-3 px-3.5 py-1.5">
                  <span className="text-[#666660]">Chiết khấu ưu đãi (Discount)</span>
                  <span className="whitespace-nowrap font-mono font-medium tabular-nums text-[#15803D]">
                    -{FORMAT_VND(receipt.totals.discountTotalVnd)}
                  </span>
                </div>
              ) : null}

              <div className="flex items-center justify-between gap-3 px-3.5 py-1.5">
                <span className="text-[#666660]">Phí vận chuyển (Shipping)</span>
                <span className="whitespace-nowrap font-mono font-medium tabular-nums text-[#111111]">
                  {FORMAT_VND(receipt.totals.shippingFeeVnd)}
                </span>
              </div>

              <div className="flex items-center justify-between gap-3 bg-[#F6F6F5] px-3.5 py-1.5 text-[10.5px]">
                <span className="text-[#666660]">
                  Trong đó giá trước thuế (Before VAT)
                </span>
                <span className="whitespace-nowrap font-mono tabular-nums text-[#666660]">
                  {FORMAT_VND(receipt.totals.netBeforeVatVnd)}
                </span>
              </div>

              <div className="flex items-center justify-between gap-3 bg-[#F6F6F5] px-3.5 py-1.5 text-[10.5px]">
                <span className="text-[#666660]">
                  Thuế GTGT đã bao gồm (VAT {receipt.totals.vatRatePct}%)
                </span>
                <span className="whitespace-nowrap font-mono tabular-nums text-[#666660]">
                  {FORMAT_VND(receipt.totals.vatAmountVnd)}
                </span>
              </div>

              <div className="flex items-center justify-between gap-3 bg-[#111111] px-3.5 py-2 text-[13px] font-bold text-[#FFFFFF] print:bg-[#F6F6F5] print:text-[#111111]">
                <span>
                  {isRefund
                    ? 'TỔNG TIỀN HOÀN TRẢ (REFUND)'
                    : 'TỔNG CỘNG THANH TOÁN (TOTAL)'}
                </span>
                <span
                  data-testid="tryvibe-receipt-grand-total"
                  className="whitespace-nowrap font-mono text-[15px] font-extrabold tabular-nums"
                >
                  {FORMAT_VND(receipt.totals.grandTotalVnd)}
                </span>
              </div>

              <div className="px-3.5 py-2 text-[11px] leading-snug text-[#111111]">
                <span className="text-[#666660]">Số tiền bằng chữ (In Words): </span>
                <strong data-testid="tryvibe-receipt-amount-words">
                  {receipt.amountInWordsVi}
                </strong>
              </div>
            </div>
          </section>
        </div>

        {/* Footer: QR + Verification Short Code on Left | Signatures & Circular Red Stamp on Right */}
        <footer className="mt-4 grid gap-4 border-t border-[#E5E5E3] pt-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
          <div className="flex items-start gap-3">
            <TryVibeIsoQrSvg value={receipt.verifyUrl} sizePx={86} />
            <div className="min-w-0 space-y-1 text-[10.5px]">
              <p className="text-[11px] font-bold uppercase tracking-[0.06em] text-[#111111]">
                QUÉT MÃ TRA CỨU BIÊN LAI &amp; XÁC THỰC ĐIỆN TỬ
              </p>
              <p className="text-[#666660]">Mã tra cứu / HMAC Verification:</p>
              <code
                data-testid="tryvibe-receipt-short-hmac"
                className="inline-block rounded border border-[#E5E5E3] bg-[#F6F6F5] px-2 py-0.5 font-mono text-[10.5px] font-bold tracking-[0.04em] text-[#111111]"
              >
                {receipt.verificationShortCode}
              </code>
              <p className="pt-0.5 text-[10px] leading-snug text-[#666660]">
                Biên lai này là chứng từ hợp lệ ghi nhận giao dịch tại TryVibe Fashion Store.
                Quét mã QR để đối chiếu chữ ký số HMAC-SHA256 trực tuyến.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 text-center text-[10.5px]">
            <div className="flex flex-col justify-between">
              <div>
                <p className="font-bold text-[#111111]">Người mua hàng</p>
                <p className="text-[9.5px] text-[#666660]">Customer</p>
              </div>
              <div className="mt-5 border-t border-[#E5E5E3] pt-1">
                <p className="text-[9.5px] italic text-[#666660]">
                  Xác nhận giao dịch điện tử
                </p>
              </div>
            </div>

            <div className="flex flex-col justify-between">
              <div>
                <p className="font-bold text-[#111111]">Người lập phiếu</p>
                <p className="text-[9.5px] text-[#666660]">Cashier</p>
              </div>
              <div className="mt-5 border-t border-[#E5E5E3] pt-1">
                <p
                  data-testid="tryvibe-receipt-cashier-name"
                  className="font-semibold text-[#111111]"
                >
                  {receipt.cashierDisplayName}
                </p>
              </div>
            </div>

            <div className="flex flex-col items-center justify-between">
              <div>
                <p className="font-bold text-[#111111]">Đại diện</p>
                <p className="text-[9.5px] text-[#666660]">TryVibe Fashion Store</p>
              </div>
              <div className="my-0.5 scale-90">
                <TryVibeElectronicRedStampSvg isRefund={isRefund} />
              </div>
              <p className="text-[9.5px] text-[#666660]">(Ký, đóng dấu điện tử)</p>
            </div>
          </div>
        </footer>

        <div className="mt-3.5 border-t border-[#E5E5E3] pt-2.5 text-center text-[10px] text-[#666660]">
          Cảm ơn Quý khách đã mua sắm tại TryVibe Fashion Store • Chăm sóc khách hàng: 1900 6868 |
          support@tryvibefashion.vn
        </div>
      </div>
    </article>
  );
}

// ============================================================================
// 6. Storefront Modal Wrapper with Auto Fit-to-Viewport, [In biên lai] & [Tải PDF]
// ============================================================================

export interface TryVibeReceiptPreviewModalProps {
  open: boolean;
  receipt: TryVibeReceiptViewModel | null;
  downloadingPdf?: boolean;
  onDownloadPdf?: () => void;
  onClose: () => void;
}

const DESKTOP_FIT_SHEET_WIDTH_PX = 860;

export function TryVibeReceiptPreviewModal({
  open,
  receipt,
  downloadingPdf = false,
  onDownloadPdf,
  onClose,
}: TryVibeReceiptPreviewModalProps) {
  useScrollLock(open);

  const [viewMode, setViewMode] = useState<'fit' | 'actual'>('fit');
  const [fitMetrics, setFitMetrics] = useState<{
    scale: number;
    sheetWidth: number;
    sheetHeight: number;
    isDesktopViewport: boolean;
  }>({
    scale: 1,
    sheetWidth: DESKTOP_FIT_SHEET_WIDTH_PX,
    sheetHeight: 0,
    isDesktopViewport: true,
  });

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setViewMode('fit');
    if (viewportRef.current) {
      viewportRef.current.scrollTop = 0;
    }
  }, [open, receipt?.receiptNumber]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return undefined;
    const viewportEl = viewportRef.current;
    const sheetEl = sheetRef.current;
    if (!viewportEl || !sheetEl) return undefined;

    const recalc = () => {
      const vpW = viewportEl.clientWidth;
      const vpH = viewportEl.clientHeight;
      const isDesktop = vpW >= 640;
      const naturalW = isDesktop ? DESKTOP_FIT_SHEET_WIDTH_PX : sheetEl.offsetWidth;
      const naturalH = sheetEl.offsetHeight;
      if (naturalW <= 0 || naturalH <= 0) return;

      const computed = isDesktop
        ? computeReceiptModalFitScale({
            viewportWidth: vpW,
            viewportHeight: vpH,
            sheetWidth: naturalW,
            sheetHeight: naturalH,
            paddingX: 28,
            paddingY: 20,
            minScale: 0.45,
          })
        : {
            scale: 1,
            scaledWidth: naturalW,
            scaledHeight: naturalH,
            shouldScale: false,
          };

      setFitMetrics((prev) => {
        if (
          Math.abs(prev.scale - computed.scale) < 0.005 &&
          Math.abs(prev.sheetWidth - naturalW) <= 1 &&
          Math.abs(prev.sheetHeight - naturalH) <= 1 &&
          prev.isDesktopViewport === isDesktop
        ) {
          return prev;
        }
        return {
          scale: computed.scale,
          sheetWidth: naturalW,
          sheetHeight: naturalH,
          isDesktopViewport: isDesktop,
        };
      });
    };

    recalc();
    const rafId = window.requestAnimationFrame(recalc);

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', recalc);
      return () => {
        window.cancelAnimationFrame(rafId);
        window.removeEventListener('resize', recalc);
      };
    }

    const observer = new ResizeObserver(recalc);
    observer.observe(viewportEl);
    observer.observe(sheetEl);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [open, receipt?.receiptNumber, viewMode]);

  if (!open || !receipt || typeof document === 'undefined') return null;

  const isFitApplied =
    viewMode === 'fit' &&
    fitMetrics.isDesktopViewport &&
    fitMetrics.sheetHeight > 0 &&
    fitMetrics.scale < 0.995;
  const scalePercent = Math.round((viewMode === 'fit' ? fitMetrics.scale : 1) * 100);

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Biên lai bản mềm ${receipt.receiptNumber}`}
      data-testid="tryvibe-receipt-preview-modal"
      data-lenis-prevent=""
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[1300] flex items-center justify-center bg-[#111111]/75 p-2 backdrop-blur-sm sm:p-3"
    >
      <style>{`
        @media print {
          body * { visibility: hidden !important; }
          #tryvibe-storefront-modal-sheet, #tryvibe-storefront-modal-sheet * {
            visibility: visible !important;
          }
          #tryvibe-storefront-modal-sheet {
            position: fixed !important;
            inset: 0 !important;
            width: 100% !important;
            max-width: none !important;
            margin: 0 !important;
            padding: 12mm !important;
            background: #FFFFFF !important;
            box-shadow: none !important;
            transform: none !important;
          }
        }
      `}</style>

      <div className="flex h-[95dvh] max-h-[95dvh] w-full max-w-[940px] flex-col overflow-hidden rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] shadow-2xl">
        {/* Top Action Bar (pinned, never overlapped by site navbar) */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[#E5E5E3] bg-[#111111] px-4 py-2.5 text-[#FFFFFF] sm:px-5 print:hidden">
          <div className="min-w-0">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.18em] text-[#D4D4D0]">
              BIÊN LAI BẢN MỀM QUY CHUẨN · TRYVIBE FASHION STORE
            </p>
            <h3 className="truncate font-mono text-sm font-bold text-[#FFFFFF]">
              {receipt.receiptNumber} · Đơn #{receipt.orderCode}
            </h3>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {fitMetrics.isDesktopViewport ? (
              <button
                type="button"
                data-testid="tryvibe-receipt-modal-zoom-toggle-btn"
                onClick={() => {
                  setViewMode((prev) => (prev === 'fit' ? 'actual' : 'fit'));
                  if (viewportRef.current) viewportRef.current.scrollTop = 0;
                }}
                className="whitespace-nowrap rounded-lg border border-white/25 bg-white/10 px-3 py-1.5 font-mono text-[11px] font-medium text-[#FFFFFF] transition-colors hover:bg-white/20"
                title={
                  viewMode === 'fit'
                    ? 'Phóng to kích thước chuẩn 100%'
                    : 'Thu gọn vừa trọn 1 khung màn hình'
                }
              >
                {viewMode === 'fit'
                  ? `Toàn trang (${scalePercent}%) · Phóng to 100%`
                  : 'Đang xem 100% · Vừa màn hình'}
              </button>
            ) : null}
            <button
              type="button"
              data-testid="tryvibe-receipt-modal-print-btn"
              onClick={() => window.print()}
              className="whitespace-nowrap rounded-lg border border-white/35 bg-transparent px-3.5 py-1.5 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
            >
              In biên lai
            </button>
            {onDownloadPdf ? (
              <button
                type="button"
                data-testid="tryvibe-receipt-modal-download-pdf-btn"
                disabled={downloadingPdf}
                onClick={onDownloadPdf}
                className="whitespace-nowrap rounded-lg bg-[#FFFFFF] px-3.5 py-1.5 text-xs font-semibold text-[#111111] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {downloadingPdf ? 'Đang tải PDF...' : 'Tải PDF'}
              </button>
            ) : null}
            <button
              type="button"
              data-testid="tryvibe-receipt-modal-close-btn"
              onClick={onClose}
              className="whitespace-nowrap rounded-lg border border-white/25 px-3 py-1.5 text-xs text-[#FFFFFF]/90 hover:bg-white/10"
            >
              Đóng (Esc)
            </button>
          </div>
        </div>

        {/* Auto-Fit Sheet Preview (Full page visible at 100% browser zoom; scrolls cleanly when zoomed to 100%) */}
        <div
          ref={viewportRef}
          data-lenis-prevent=""
          data-testid="tryvibe-receipt-modal-viewport"
          className="flex min-h-0 flex-1 flex-col items-center overflow-auto overscroll-contain bg-[#F6F6F5] px-3 py-2.5 sm:px-4 sm:py-3"
        >
          <div
            className="my-auto shrink-0 print:!h-auto print:!w-full"
            style={
              isFitApplied
                ? {
                    width: `${Math.ceil(fitMetrics.sheetWidth * fitMetrics.scale)}px`,
                    height: `${Math.ceil(fitMetrics.sheetHeight * fitMetrics.scale)}px`,
                  }
                : {
                    width: fitMetrics.isDesktopViewport ? `${DESKTOP_FIT_SHEET_WIDTH_PX}px` : '100%',
                    maxWidth: '100%',
                  }
            }
          >
            <div
              ref={sheetRef}
              className="origin-top-left print:!w-full print:!transform-none"
              style={
                isFitApplied
                  ? {
                      width: `${fitMetrics.sheetWidth}px`,
                      transform: `scale(${fitMetrics.scale})`,
                    }
                  : fitMetrics.isDesktopViewport && viewMode === 'fit'
                    ? { width: `${DESKTOP_FIT_SHEET_WIDTH_PX}px` }
                    : undefined
              }
            >
              <TryVibeReceiptDocumentView
                receipt={receipt}
                printableId="tryvibe-storefront-modal-sheet"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}
