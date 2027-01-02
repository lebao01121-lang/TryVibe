'use client';

import Link from 'next/link';
import { useMemo } from 'react';
import { BRAND_IDENTITY } from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { FORMAT_VND } from '@/lib/catalog-data';
import {
  buildOrderConfirmationCardFromReservation,
  normalizeOrderConfirmationCard,
  sanitizeCustomerFacingCopy,
  sanitizeSafeExternalHttpUrl,
  sanitizeSafeRelativeOrderHref,
  type OrderConfirmationCardData,
  type OrderConfirmationCardItem,
} from './storefront-chat-api';

export {
  buildOrderConfirmationCardFromReservation,
  normalizeOrderConfirmationCard,
  sanitizeSafeExternalHttpUrl,
  type OrderConfirmationCardData,
  type OrderConfirmationCardItem,
};

// ============================================================================
// Pure Formatting & Link Helpers (100% deterministic)
// ============================================================================

export const ORDER_CONFIRMATION_HEADER_VI =
  'THÔNG BÁO ĐẶT HÀNG THÀNH CÔNG' as const;

export const ORDER_CONFIRMATION_CTA_VI = 'TRA CỨU ĐƠN HÀNG' as const;

/**
 * Formats deposit amount in Vietnamese (`0 VNĐ` when zero so the 0-VND
 * showroom hold badge matches the ZBS / Meta Utility card specification).
 */
export function formatDepositAmountVi(
  depositRequiredVnd: number | null | undefined,
): string {
  const safeVal =
    typeof depositRequiredVnd === 'number' &&
    Number.isFinite(depositRequiredVnd) &&
    depositRequiredVnd > 0
      ? Math.round(depositRequiredVnd)
      : 0;
  if (safeVal === 0) {
    return '0 VNĐ';
  }
  return `${safeVal.toLocaleString('vi-VN')} VNĐ`;
}

/**
 * Formats reservation expiry timestamp into concise Vietnamese `HH:mm · dd/MM/yyyy`.
 */
export function formatReservationExpiryVi(
  iso: string | null | undefined,
): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  const timePart = new Intl.DateTimeFormat('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(parsed);
  const datePart = new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(parsed);
  return `${timePart} · ${datePart}`;
}

/**
 * Resolves the safe root-relative lookup href `/tra-cuu-don-hang?code=...`.
 */
export function resolveOrderLookupHref(
  orderCode: string,
  explicitLookupUrl?: string | null,
): string {
  const cleanCode = orderCode.replace(/^#+/, '').trim();
  const safeExplicit = sanitizeSafeRelativeOrderHref(explicitLookupUrl);
  if (safeExplicit && safeExplicit.startsWith('/tra-cuu-don-hang')) {
    return safeExplicit;
  }
  return `/tra-cuu-don-hang?code=${encodeURIComponent(cleanCode)}`;
}

/**
 * Resolves the safe root-relative receipt verification href `/bien-lai/...`
 * when a receipt token/code is available.
 */
export function resolveReceiptHref(
  receiptCode: string | null | undefined,
): string | null {
  if (typeof receiptCode !== 'string') return null;
  const cleaned = receiptCode.trim();
  if (!cleaned || /[/\\\r\n\0]/.test(cleaned)) {
    return null;
  }
  return `/bien-lai/${encodeURIComponent(cleaned)}`;
}

// ============================================================================
// Crisp Quiet-Luxury Hairline SVG Icons
// ============================================================================

function IconCheckBadge({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="12" cy="12" r="9.5" />
      <path d="M8.5 12.2l2.4 2.4 4.8-5.1" />
    </svg>
  );
}

function IconMapPin({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1116 0z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  );
}

function IconClock({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function IconExternalLink({ className = 'h-3 w-3' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M15 3h6v6" />
      <path d="M10 14L21 3" />
      <path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6" />
    </svg>
  );
}

function IconReceipt({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M4 3v18l3-2 3 2 2-2 2 2 3-2 3 2V3z" />
      <path d="M8 8h8" />
      <path d="M8 12h8" />
      <path d="M8 16h5" />
    </svg>
  );
}

// ============================================================================
// Component
// ============================================================================

export interface OrderConfirmationRichCardProps {
  card: OrderConfirmationCardData;
  onCloseDrawer?: () => void;
  className?: string;
}

const ORDER_ITEMS_PAGE_SIZE_OPTIONS = [5, 10, 20, 50] as const;

export function OrderConfirmationRichCard({
  card,
  onCloseDrawer,
  className = '',
}: OrderConfirmationRichCardProps) {
  const items = useMemo(() => card.items ?? [], [card.items]);
  const itemsPagination = usePagination(items, {
    initialPageSize: 5,
    resetDeps: [card.orderCode, items.length],
  });

  const cleanOrderCode = card.orderCode.replace(/^#+/, '').trim();
  const isZeroVndDeposit = (card.depositRequiredVnd ?? 0) === 0;
  const depositLabel = formatDepositAmountVi(card.depositRequiredVnd);
  const formattedExpiry = formatReservationExpiryVi(card.reservationExpiresAt);
  const lookupHref = resolveOrderLookupHref(cleanOrderCode, card.lookupUrl);
  const receiptHref = resolveReceiptHref(card.receiptCode);
  const safeMapsUrl = sanitizeSafeExternalHttpUrl(card.googleMapsUrl);
  const safeStatusLabel = sanitizeCustomerFacingCopy(
    card.statusLabelVi,
    card.orderType === 'RESERVE_IN_STORE'
      ? 'Đã xác nhận giữ hàng tại Showroom'
      : 'Đã xác nhận đơn hàng',
  );

  return (
    <section
      aria-label={ORDER_CONFIRMATION_HEADER_VI}
      data-testid="storefront-order-confirmation-rich-card"
      className={`w-full max-w-[368px] shrink-0 overflow-hidden rounded-[18px] border border-[#E5E5E3] bg-[#FFFFFF] text-[#111111] shadow-[0_8px_24px_-12px_rgba(17,17,17,0.18)] ${className}`}
    >
      {/* Minimalist Retail Black Header Band */}
      <div className="bg-[#111111] px-3.5 py-3 text-[#FFFFFF]">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-[9.5px] font-semibold tracking-[0.18em] uppercase text-white/70">
              {BRAND_IDENTITY.fullName}
            </p>
            <h4
              data-testid="order-confirmation-header"
              className="mt-0.5 text-[12px] font-semibold tracking-[0.04em] text-[#FFFFFF]"
            >
              {ORDER_CONFIRMATION_HEADER_VI}
            </h4>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-white/25 bg-[#27272A] px-2 py-0.5 text-[10px] font-semibold whitespace-nowrap text-[#FFFFFF]">
            <IconCheckBadge className="h-3 w-3 shrink-0" />
            <span>
              {card.orderType === 'RESERVE_IN_STORE'
                ? 'Giữ mẫu 0₫'
                : 'Đã xác nhận'}
            </span>
          </span>
        </div>
        <p className="mt-1 text-[10.5px] text-white/80">{safeStatusLabel}</p>
      </div>

      {/* Card Body */}
      <div className="space-y-2.5 p-3.5">
        {/* Order Code & Branch Info */}
        <div className="rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-[10.5px] font-medium text-[#666660]">
              {card.orderType === 'RESERVE_IN_STORE'
                ? 'Mã phiếu giữ mẫu'
                : 'Mã đơn hàng'}
            </span>
            <span
              data-testid="order-confirmation-code"
              className="rounded-md bg-[#F6F6F5] px-2 py-0.5 font-mono text-[11.5px] font-semibold whitespace-nowrap tabular-nums text-[#111111]"
            >
              {cleanOrderCode}
            </span>
          </div>

          {card.customerName || card.maskedCustomerPhone ? (
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5 border-t border-[#E5E5E3] pt-1.5 text-[11px] text-[#666660]">
              {card.customerName ? (
                <span
                  title={card.customerName}
                  className="max-w-[180px] truncate font-medium text-[#111111]"
                >
                  {card.customerName}
                </span>
              ) : null}
              {card.maskedCustomerPhone ? (
                <span className="font-mono text-[10.5px] whitespace-nowrap tabular-nums text-[#666660]">
                  {card.maskedCustomerPhone}
                </span>
              ) : null}
            </div>
          ) : null}

          {card.pickupWarehouseName || card.pickupAddressVi ? (
            <div
              data-testid="order-confirmation-branch"
              className="mt-2 border-t border-[#E5E5E3] pt-2"
            >
              <div className="flex items-start gap-1.5">
                <IconMapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#111111]" />
                <div className="min-w-0 flex-1">
                  {card.pickupWarehouseName ? (
                    <p
                      title={card.pickupWarehouseName}
                      className="max-w-[260px] truncate text-[11.5px] font-semibold text-[#111111]"
                    >
                      {card.pickupWarehouseName}
                    </p>
                  ) : null}
                  {card.pickupAddressVi ? (
                    <p
                      title={card.pickupAddressVi}
                      className="mt-0.5 max-w-[260px] truncate text-[10.5px] text-[#666660]"
                    >
                      {card.pickupAddressVi}
                    </p>
                  ) : null}
                  {safeMapsUrl ? (
                    <a
                      href={safeMapsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-1 inline-flex items-center gap-1 text-[10.5px] font-semibold whitespace-nowrap text-[#111111] underline-offset-2 hover:text-[#666660] hover:underline"
                    >
                      <span>Xem chỉ đường Google Maps</span>
                      <IconExternalLink className="h-3 w-3 shrink-0" />
                    </a>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}
        </div>

        {/* Paginated Item Table (wrapped in overflow-x-auto w-full per mandatory table rule) */}
        {items.length > 0 ? (
          <div className="rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-2">
            <div className="overflow-x-auto w-full">
              <table className="w-full border-collapse text-left text-[11px]">
                <thead>
                  <tr className="border-b border-[#E5E5E3] text-[10px] font-semibold uppercase tracking-[0.04em] text-[#666660]">
                    <th className="py-1 pr-2 font-semibold">Sản phẩm</th>
                    <th className="py-1 px-1.5 text-right font-semibold whitespace-nowrap">
                      SL
                    </th>
                    <th className="py-1 pl-1.5 text-right font-semibold whitespace-nowrap">
                      Thành tiền
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F6F6F5]">
                  {itemsPagination.pageItems.map((item, idx) => {
                    const lineTotal = item.unitPriceVnd * item.qty;
                    const variantLabel = `${item.colorName} · Size ${item.sizeCode}`;
                    return (
                      <tr key={`${item.skuCode}-${idx}`}>
                        <td className="py-1.5 pr-2 align-top">
                          <p
                            title={item.productName}
                            className="max-w-[165px] truncate font-medium text-[#111111]"
                          >
                            {item.productName}
                          </p>
                          <p
                            title={variantLabel}
                            className="max-w-[165px] truncate text-[10px] text-[#666660]"
                          >
                            {variantLabel}
                          </p>
                        </td>
                        <td className="py-1.5 px-1.5 text-right align-top font-mono whitespace-nowrap tabular-nums text-[#666660]">
                          x{item.qty}
                        </td>
                        <td className="py-1.5 pl-1.5 text-right align-top font-mono font-medium whitespace-nowrap tabular-nums text-[#111111]">
                          {FORMAT_VND(lineTotal)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <PaginationBar
              compact
              page={itemsPagination.page}
              totalPages={itemsPagination.totalPages}
              totalItems={itemsPagination.totalItems}
              pageSize={itemsPagination.pageSize}
              onPageChange={itemsPagination.setPage}
              onPageSizeChange={itemsPagination.setPageSize}
              pageSizeOptions={ORDER_ITEMS_PAGE_SIZE_OPTIONS}
              itemLabel="sản phẩm"
              ariaLabel="Phân trang danh sách sản phẩm trong đơn"
              testId="order-confirmation-items-pagination"
            />
          </div>
        ) : null}

        {/* Financial Summary + Highlighted 0 VNĐ Deposit + Expiry */}
        <div className="space-y-1.5 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-2.5">
          <div className="flex items-center justify-between gap-2 text-[11.5px]">
            <span className="text-[#666660]">Tổng tiền</span>
            <span
              data-testid="order-confirmation-total"
              className="font-mono font-semibold whitespace-nowrap tabular-nums text-[#111111]"
            >
              {FORMAT_VND(card.totalAmountVnd)}
            </span>
          </div>

          <div
            data-testid="order-confirmation-deposit-row"
            className={`flex items-center justify-between gap-2 rounded-lg border px-2 py-1.5 text-[11.5px] font-semibold ${
              isZeroVndDeposit
                ? 'border-[#15803D]/30 bg-emerald-50 text-[#15803D]'
                : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111]'
            }`}
          >
            <span className="whitespace-nowrap">Số tiền đặt trước:</span>
            <span
              data-testid="order-confirmation-deposit-amount"
              className="font-mono whitespace-nowrap tabular-nums"
            >
              {depositLabel}
            </span>
          </div>

          {formattedExpiry ? (
            <div
              data-testid="order-confirmation-expiry"
              className="flex items-center justify-between gap-2 pt-0.5 text-[10.5px] text-[#666660]"
            >
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <IconClock className="h-3 w-3 shrink-0 text-[#666660]" />
                <span>Giữ mẫu đến:</span>
              </span>
              <span className="font-mono font-semibold whitespace-nowrap tabular-nums text-[#111111]">
                {formattedExpiry}
              </span>
            </div>
          ) : null}
        </div>

        {/* Primary & Secondary CTAs */}
        <div className="flex flex-col gap-1.5 pt-0.5">
          <Link
            href={lookupHref}
            data-testid="order-confirmation-lookup-cta"
            onClick={() => onCloseDrawer?.()}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-full bg-[#111111] px-3.5 py-2 text-[11.5px] font-semibold tracking-[0.05em] whitespace-nowrap text-[#FFFFFF] shadow-xs transition-colors hover:bg-[#27272A]"
          >
            <span>{ORDER_CONFIRMATION_CTA_VI}</span>
          </Link>

          {receiptHref ? (
            <Link
              href={receiptHref}
              data-testid="order-confirmation-receipt-cta"
              onClick={() => onCloseDrawer?.()}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-1.5 text-[11px] font-semibold whitespace-nowrap text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
            >
              <IconReceipt className="h-3.5 w-3.5 shrink-0" />
              <span>Xem biên lai điện tử</span>
            </Link>
          ) : null}
        </div>
      </div>
    </section>
  );
}
