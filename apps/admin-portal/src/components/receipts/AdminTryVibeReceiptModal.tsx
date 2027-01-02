'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  encodeIsoQrMatrix,
  numberToVietnameseDongWords,
  PaymentMethod,
  ReceiptType,
  Role,
  type BuyerVatInfo,
  type OrderDTO,
  type PaymentReceiptDTO,
} from '@atelier/contracts';
import {
  formatVnd as FORMAT_VND,
  maskPhoneForOrderStaff,
  maskStreetAddressForOrderStaff,
} from '@/lib/admin-format';
import { getStorefrontBaseUrl } from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';

export { maskPhoneForOrderStaff, maskStreetAddressForOrderStaff };

export const encodeAdminIsoQrMatrix = encodeIsoQrMatrix;

// ============================================================================
// Role-Aware Partial-PII Masking & Receipt Totals Helpers
// ============================================================================

function formatVietnameseWordsWithPeriod(amountVnd: number): string {
  const safe = Math.abs(Math.round(Number.isFinite(amountVnd) ? amountVnd : 0));
  const raw = numberToVietnameseDongWords(safe).trim();
  if (!raw) return 'Không đồng.';
  const cap = `${raw.charAt(0).toUpperCase()}${raw.slice(1)}`;
  return cap.endsWith('.') ? cap : `${cap}.`;
}

function deriveShortVerificationCode(
  hmacOrToken: string | null | undefined,
  receiptNumber: string,
  paidAtIso?: string | null,
): string {
  const yearMatch = /BL-(\d{4})-(\d{1,8})/i.exec(receiptNumber);
  const year = yearMatch?.[1]
    ? Number(yearMatch[1])
    : paidAtIso && Number.isFinite(Date.parse(paidAtIso))
      ? new Date(paidAtIso).getUTCFullYear()
      : 2026;
  const seqDigits = (yearMatch?.[2] ?? receiptNumber.replace(/\D/g, ''))
    .slice(-4)
    .padStart(4, '0');
  const raw = (hmacOrToken ?? '').trim();
  const dotIdx = raw.indexOf('.');
  const sig = (dotIdx >= 0 ? raw.slice(dotIdx + 1) : raw)
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
  const blockA = `${seqDigits}${sig.slice(0, 1) || 'A'}`.slice(0, 5);
  const blockB = (sig.slice(1, 5) || sig.slice(0, 4) || 'DF82').padEnd(4, '0');
  return `TV-HMAC-${blockA}-${blockB}-${year}`;
}

function formatPaymentMethodVi(method: string | null | undefined): string {
  const upper = (method ?? '').trim().toUpperCase();
  switch (upper) {
    case PaymentMethod.VIETQR:
    case 'SEPAY':
    case 'BANK_TRANSFER':
      return 'Chuyển khoản mã VietQR';
    case PaymentMethod.COD:
      return 'Thanh toán khi nhận hàng (COD)';
    case PaymentMethod.VNPAY:
      return 'Cổng thanh toán VNPay';
    case PaymentMethod.MOMO:
      return 'Ví điện tử MoMo';
    case 'PAYOS':
      return 'Chuyển khoản nhanh PayOS';
    case 'POS_CARD':
      return 'Quẹt thẻ ngân hàng tại quầy';
    case 'CASH':
    case 'POS_CASH':
      return 'Tiền mặt tại quầy';
    default:
      return 'Giao dịch điện tử';
  }
}

function formatReceiptDateTimeVi(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  try {
    const parts = new Intl.DateTimeFormat('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZone: 'Asia/Ho_Chi_Minh',
    }).formatToParts(new Date(parsed));
    const map: Record<string, string> = {};
    for (const p of parts) map[p.type] = p.value;
    if (map.day && map.month && map.year && map.hour && map.minute && map.second) {
      return `${map.day}/${map.month}/${map.year} - ${map.hour}:${map.minute}:${map.second}`;
    }
  } catch {
    // Fallback below
  }
  return new Date(parsed).toLocaleString('vi-VN');
}

function asRec(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function pickStr(...candidates: unknown[]): string | null {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) return c.trim();
  }
  return null;
}

function pickNum(...candidates: unknown[]): number | null {
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) return c;
  }
  return null;
}

interface AdminReceiptLineItem {
  lineNo: number;
  skuCode: string;
  description: string;
  variantMeta: string | null;
  unit: string;
  qty: number;
  unitPriceVnd: number;
  lineTotalVnd: number;
}

export interface AdminTryVibeReceiptModalProps {
  open: boolean;
  receipts: readonly PaymentReceiptDTO[];
  initialReceiptId?: string | null;
  order?: OrderDTO | null;
  roles: readonly Role[];
  busyAction?: string | null;
  onDownloadPdf?: (receipt: PaymentReceiptDTO) => void;
  onResendEmail?: (receipt: PaymentReceiptDTO) => void;
  onClose: () => void;
}

const ADMIN_DESKTOP_FIT_SHEET_WIDTH_PX = 860;

export function AdminTryVibeReceiptModal({
  open,
  receipts,
  initialReceiptId = null,
  order = null,
  roles,
  busyAction = null,
  onDownloadPdf,
  onResendEmail,
  onClose,
}: AdminTryVibeReceiptModalProps) {
  const isSuperAdmin = roles.includes(Role.SUPER_ADMIN);
  const [selectedReceiptId, setSelectedReceiptId] = useState<string | null>(
    initialReceiptId,
  );
  const [viewMode, setViewMode] = useState<'fit' | 'actual'>('fit');
  const [fitMetrics, setFitMetrics] = useState<{
    scale: number;
    sheetWidth: number;
    sheetHeight: number;
    isDesktopViewport: boolean;
  }>({
    scale: 1,
    sheetWidth: ADMIN_DESKTOP_FIT_SHEET_WIDTH_PX,
    sheetHeight: 0,
    isDesktopViewport: true,
  });

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setSelectedReceiptId(initialReceiptId ?? receipts[0]?.id ?? null);
    setViewMode('fit');
    if (viewportRef.current) {
      viewportRef.current.scrollTop = 0;
    }
  }, [open, initialReceiptId, receipts]);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  const activeReceipt = useMemo<PaymentReceiptDTO | null>(() => {
    if (receipts.length === 0) return null;
    return (
      receipts.find((r) => r.id === selectedReceiptId) ?? receipts[0] ?? null
    );
  }, [receipts, selectedReceiptId]);

  const primarySaleReceipt = useMemo(
    () =>
      receipts.find((r) => r.receiptType !== ReceiptType.REFUND_VOUCHER) ?? null,
    [receipts],
  );

  const viewModel = useMemo(() => {
    if (!activeReceipt) return null;
    const ext = activeReceipt as PaymentReceiptDTO & {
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
    const snap = asRec(activeReceipt.snapshot);
    const snapVat = asRec(snap.buyerVatInfo);
    const orderVat: BuyerVatInfo | null = order?.buyerVatInfo ?? null;

    const rawItemsSource =
      Array.isArray(snap.items) && snap.items.length > 0
        ? snap.items
        : (order?.items ?? []).map((it) => ({
            skuCode: it.skuCode,
            productName: it.productName,
            colorName: it.colorName,
            sizeCode: it.sizeCode,
            qty: Math.max(1, it.qty - (it.cancelledQty ?? 0)),
            unitPriceVnd: it.unitPriceVnd,
            lineTotalVnd:
              it.unitPriceVnd * Math.max(1, it.qty - (it.cancelledQty ?? 0)),
          }));

    const items: AdminReceiptLineItem[] = rawItemsSource
      .map((entry, idx): AdminReceiptLineItem | null => {
        const rec = asRec(entry);
        const productName = pickStr(
          rec.productName,
          rec.itemName,
          rec.name,
          rec.title,
        );
        if (!productName) return null;
        const color = pickStr(rec.colorName, rec.color);
        const size = pickStr(rec.sizeCode, rec.size);
        const variantParts = [
          color,
          size ? (size.toLowerCase().startsWith('size') ? size : `Size ${size}`) : null,
        ].filter(Boolean);
        const qty = Math.max(1, Math.round(Number(rec.qty ?? 1) || 1));
        const unitPriceVnd = Math.max(
          0,
          Math.round(Number(rec.unitPriceVnd ?? 0) || 0),
        );
        const lineTotalVnd = Math.max(
          0,
          Math.round(Number(rec.lineTotalVnd ?? unitPriceVnd * qty) || 0),
        );
        return {
          lineNo: idx + 1,
          skuCode:
            pickStr(rec.skuCode, rec.sku) ??
            `TV-SKU-${String(idx + 1).padStart(2, '0')}`,
          description: productName,
          variantMeta: variantParts.length > 0 ? variantParts.join(' · ') : null,
          unit: pickStr(rec.unit, rec.uom) ?? 'Chiếc',
          qty,
          unitPriceVnd,
          lineTotalVnd,
        };
      })
      .filter((x): x is AdminReceiptLineItem => x !== null);

    const paidAmountVnd = Math.max(
      0,
      Math.round(Math.abs(activeReceipt.amountVnd || 0)),
    );
    const vatRatePct =
      pickNum(ext.vatRatePct, snap.vatRatePct) !== null &&
      (pickNum(ext.vatRatePct, snap.vatRatePct) ?? 8) >= 0 &&
      (pickNum(ext.vatRatePct, snap.vatRatePct) ?? 8) <= 20
        ? (pickNum(ext.vatRatePct, snap.vatRatePct) ?? 8)
        : 8;

    const shippingFeeVnd = Math.max(
      0,
      Math.round(
        pickNum(ext.shippingFeeVnd, snap.shippingFeeVnd, order?.shippingFeeVnd) ??
          0,
      ),
    );
    const itemizedDiscount =
      Math.max(0, Math.round(pickNum(ext.comboDiscountVnd, snap.comboDiscountVnd, order?.comboDiscountVnd) ?? 0)) +
      Math.max(0, Math.round(pickNum(ext.voucherDiscountVnd, snap.voucherDiscountVnd, order?.voucherDiscountVnd) ?? 0)) +
      Math.max(0, Math.round(pickNum(ext.loyaltyDiscountVnd, snap.loyaltyDiscountVnd) ?? 0));
    let discountTotalVnd = Math.max(
      0,
      Math.round(pickNum(ext.discountVnd, snap.discountVnd) ?? itemizedDiscount),
    );
    const sumLineItems = items.reduce((acc, it) => acc + it.lineTotalVnd, 0);
    let grossItemsSubtotalVnd = Math.max(
      0,
      Math.round(
        pickNum(snap.subtotalVnd, order?.subtotalVnd) ??
          (sumLineItems > 0 ? sumLineItems : paidAmountVnd),
      ),
    );
    if (grossItemsSubtotalVnd - discountTotalVnd + shippingFeeVnd !== paidAmountVnd) {
      if (grossItemsSubtotalVnd + shippingFeeVnd >= paidAmountVnd) {
        discountTotalVnd = grossItemsSubtotalVnd + shippingFeeVnd - paidAmountVnd;
      } else {
        grossItemsSubtotalVnd = Math.max(
          0,
          paidAmountVnd - shippingFeeVnd + discountTotalVnd,
        );
      }
    }

    const explicitBeforeVat = pickNum(ext.subtotalBeforeVatVnd, snap.subtotalBeforeVatVnd);
    const explicitVat = pickNum(ext.vatAmountVnd, snap.vatAmountVnd);
    const netBeforeVatVnd =
      explicitBeforeVat !== null &&
      explicitVat !== null &&
      Math.round(explicitBeforeVat) + Math.round(explicitVat) === paidAmountVnd
        ? Math.round(explicitBeforeVat)
        : vatRatePct === 0
          ? paidAmountVnd
          : Math.round(paidAmountVnd / (1 + vatRatePct / 100));
    const vatAmountVnd = paidAmountVnd - netBeforeVatVnd;

    const rawPhone =
      pickStr(
        snap.buyerPhone,
        snap.recipientPhone,
        order?.shippingAddress?.phone,
        snap.buyerPhoneMasked,
        snap.maskedPhone,
      ) ?? '—';
    const orderFullAddress = order?.shippingAddress
      ? [
          order.shippingAddress.streetLine,
          order.shippingAddress.wardName,
          order.shippingAddress.districtName,
          order.shippingAddress.provinceName,
        ]
          .filter(Boolean)
          .join(', ')
      : null;
    const rawAddress =
      pickStr(
        snap.shippingAddress,
        snap.buyerAddress,
        orderFullAddress,
        snap.maskedAddress,
      ) ?? 'Giao dịch tại TryVibe Fashion Store';

    const buyerPhone = isSuperAdmin ? rawPhone : maskPhoneForOrderStaff(rawPhone);
    const buyerAddress = isSuperAdmin
      ? rawAddress
      : maskStreetAddressForOrderStaff(rawAddress);

    const buyerCompanyName = pickStr(
      ext.buyerCompanyName,
      snap.buyerCompanyName,
      snapVat.companyName,
      orderVat?.companyName,
    );
    const buyerTaxCode = pickStr(
      ext.buyerTaxCode,
      snap.buyerTaxCode,
      snapVat.taxCode,
      orderVat?.taxCode,
    );
    const hasCorporateBuyer = Boolean(
      buyerCompanyName || buyerTaxCode,
    );

    const orderChannel =
      pickStr(ext.orderChannel, snap.orderChannel, order?.orderChannel) ??
      'STOREFRONT';
    const cashierDisplayName =
      pickStr(ext.cashierDisplayName, snap.cashierDisplayName) ??
      (orderChannel.toUpperCase() === 'POS' ||
      orderChannel.toUpperCase() === 'SHOWROOM_POS'
        ? 'Thu ngân Cửa hàng TryVibe'
        : 'Hệ thống TryVibe Online');

    const verifyUrl =
      pickStr(activeReceipt.publicVerifyUrl, snap.verifyUrl, snap.publicVerifyUrl) ??
      `${getStorefrontBaseUrl()}/bien-lai/${encodeURIComponent(activeReceipt.publicVerifyToken)}`;

    const verificationShortCode =
      pickStr(ext.verificationShortCode, snap.verificationShortCode) ??
      deriveShortVerificationCode(
        activeReceipt.hmacSignature || activeReceipt.publicVerifyToken,
        activeReceipt.receiptNumber,
        activeReceipt.paidAt,
      );

    const rawWords = pickStr(activeReceipt.amountInWordsVi, snap.amountInWordsVi);
    const amountInWordsVi = rawWords
      ? rawWords.endsWith('.')
        ? rawWords
        : `${rawWords}.`
      : formatVietnameseWordsWithPeriod(paidAmountVnd);

    return {
      receiptNumber: activeReceipt.receiptNumber,
      receiptType: activeReceipt.receiptType,
      parentReceiptNumber:
        activeReceipt.receiptType === ReceiptType.REFUND_VOUCHER
          ? pickStr(
              ext.parentReceiptNumber,
              snap.parentReceiptNumber,
              primarySaleReceipt?.receiptNumber,
            )
          : null,
      orderCode: activeReceipt.orderCode,
      paidAtIso: activeReceipt.paidAt || activeReceipt.createdAt,
      paymentMethod: activeReceipt.paymentMethod,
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
          order?.shippingAddress?.recipientName,
        ) ?? 'Khách hàng TryVibe Fashion Store',
      buyerPhone,
      buyerAddress,
      buyerEmail: pickStr(
        snap.buyerEmail,
        snapVat.invoiceEmail,
        order?.customerEmail,
      ),
      hasCorporateBuyer,
      buyerCompanyName,
      buyerTaxCode,
      cashierDisplayName,
      verificationShortCode,
      verifyUrl,
      items,
      grossItemsSubtotalVnd,
      discountTotalVnd,
      shippingFeeVnd,
      vatRatePct,
      netBeforeVatVnd,
      vatAmountVnd,
      grandTotalVnd: paidAmountVnd,
      amountInWordsVi,
    };
  }, [activeReceipt, isSuperAdmin, order, primarySaleReceipt?.receiptNumber]);

  const itemsList = useMemo(() => viewModel?.items ?? [], [viewModel?.items]);
  const itemsPag = usePagination(itemsList, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [viewModel?.receiptNumber],
  });

  const qrMatrix = useMemo(
    () => encodeAdminIsoQrMatrix(viewModel?.verifyUrl ?? 'https://www.tryvibefashion.vn'),
    [viewModel?.verifyUrl],
  );

  useEffect(() => {
    if (!open || !viewModel) return undefined;
    const viewportEl = viewportRef.current;
    const sheetEl = sheetRef.current;
    if (!viewportEl || !sheetEl) return undefined;

    const recalc = () => {
      const vpW = viewportEl.clientWidth;
      const vpH = viewportEl.clientHeight;
      const isDesktop = vpW >= 640;
      const naturalW = isDesktop ? ADMIN_DESKTOP_FIT_SHEET_WIDTH_PX : sheetEl.offsetWidth;
      const naturalH = sheetEl.offsetHeight;
      if (naturalW <= 0 || naturalH <= 0) return;

      const availW = Math.max(0, vpW - 28);
      const availH = Math.max(0, vpH - 20);
      const rawScale = isDesktop ? Math.min(1, availW / naturalW, availH / naturalH) : 1;
      const clamped = Math.min(1, Math.max(0.45, rawScale));
      const rounded = Math.round(clamped * 1000) / 1000;
      const nextScale = rounded < 0.995 ? rounded : 1;

      setFitMetrics((prev) => {
        if (
          Math.abs(prev.scale - nextScale) < 0.005 &&
          Math.abs(prev.sheetWidth - naturalW) <= 1 &&
          Math.abs(prev.sheetHeight - naturalH) <= 1 &&
          prev.isDesktopViewport === isDesktop
        ) {
          return prev;
        }
        return {
          scale: nextScale,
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
  }, [open, viewModel, viewMode]);

  if (!open || !activeReceipt || !viewModel || typeof document === 'undefined') {
    return null;
  }

  const isFitApplied =
    viewMode === 'fit' &&
    fitMetrics.isDesktopViewport &&
    fitMetrics.sheetHeight > 0 &&
    fitMetrics.scale < 0.995;
  const scalePercent = Math.round((viewMode === 'fit' ? fitMetrics.scale : 1) * 100);

  const isRefund = viewModel.receiptType === ReceiptType.REFUND_VOUCHER;
  const isCod =
    viewModel.receiptType === ReceiptType.COD_COLLECTED ||
    viewModel.paymentMethod.trim().toUpperCase() === PaymentMethod.COD;
  const statusText = isRefund
    ? 'ĐÃ HOÀN TIỀN ĐẦY ĐỦ [✓]'
    : isCod
      ? 'ĐÃ THU TIỀN COD [✓]'
      : 'ĐÃ THANH TOÁN ĐỦ [✓]';
  const stampCenterText = isRefund ? 'ĐÃ HOÀN TIỀN' : 'ĐÃ THU TIỀN';
  const stampSubText = isRefund ? 'ĐÃ HOÀN TRẢ' : 'ĐÃ THANH TOÁN ĐỦ';
  const quietZone = 4;
  const qrTotalModules = qrMatrix.size + quietZone * 2;

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Biên lai bản mềm TryVibe ${viewModel.receiptNumber}`}
      data-testid="admin-tryvibe-receipt-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[1300] flex items-center justify-center bg-black/75 p-2 backdrop-blur-sm sm:p-3"
    >
      <style>{`
        @media print {
          body * { visibility: hidden !important; }
          #admin-tryvibe-receipt-sheet, #admin-tryvibe-receipt-sheet * {
            visibility: visible !important;
          }
          #admin-tryvibe-receipt-sheet {
            position: fixed !important;
            inset: 0 !important;
            width: 100% !important;
            max-width: none !important;
            margin: 0 !important;
            padding: 10mm !important;
            background: #FFFFFF !important;
            box-shadow: none !important;
            transform: none !important;
          }
        }
      `}</style>

      <div className="flex h-[95dvh] max-h-[95dvh] w-full max-w-[940px] flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#17181C] shadow-2xl">
        {/* Top Modal Action Bar */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#111214] px-4 py-2.5 text-white sm:px-5 print:hidden">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-zinc-400">
                BIÊN LAI BẢN MỀM QUY CHUẨN · TRYVIBE FASHION STORE
              </p>
              <span
                data-testid="admin-receipt-rbac-badge"
                className={`whitespace-nowrap rounded-md border px-2 py-0.5 text-[10px] font-semibold ${
                  isSuperAdmin
                    ? 'border-emerald-400/40 bg-emerald-950/70 text-emerald-300'
                    : 'border-amber-400/45 bg-amber-950/70 text-amber-300'
                }`}
              >
                {isSuperAdmin
                  ? '👁️ Hiển thị đầy đủ (Quản trị viên)'
                  : '🔒 Đã che một phần thông tin (Chế độ CSKH)'}
              </span>
            </div>
            <h3 className="mt-0.5 truncate font-mono text-sm font-bold text-white">
              {viewModel.receiptNumber} · Đơn #{viewModel.orderCode}
            </h3>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {fitMetrics.isDesktopViewport ? (
              <button
                type="button"
                data-testid="admin-receipt-modal-zoom-toggle-btn"
                onClick={() => {
                  setViewMode((prev) => (prev === 'fit' ? 'actual' : 'fit'));
                  if (viewportRef.current) viewportRef.current.scrollTop = 0;
                }}
                className="whitespace-nowrap rounded-lg border border-white/15 bg-white/8 px-3 py-1.5 font-mono text-[11px] font-medium text-zinc-200 transition-colors hover:border-white/35 hover:text-white"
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
              data-testid="admin-receipt-modal-print-btn"
              onClick={() => window.print()}
              className="whitespace-nowrap rounded-lg border border-white/20 bg-white/8 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-white hover:text-[#111111]"
            >
              In biên lai
            </button>
            {onDownloadPdf ? (
              <button
                type="button"
                data-testid="admin-receipt-modal-pdf-btn"
                disabled={busyAction === `receipt-pdf-${activeReceipt.id}`}
                onClick={() => onDownloadPdf(activeReceipt)}
                className="whitespace-nowrap rounded-lg bg-white px-3.5 py-1.5 text-xs font-semibold text-[#111111] transition-colors hover:bg-zinc-200 disabled:opacity-50"
              >
                {busyAction === `receipt-pdf-${activeReceipt.id}`
                  ? 'Đang tải PDF...'
                  : 'Tải PDF Biên lai'}
              </button>
            ) : null}
            {onResendEmail ? (
              <button
                type="button"
                data-testid="admin-receipt-modal-resend-email-btn"
                disabled={busyAction === `receipt-email-${activeReceipt.id}`}
                onClick={() => onResendEmail(activeReceipt)}
                className="whitespace-nowrap rounded-lg border border-emerald-400/45 bg-emerald-950/60 px-3 py-1.5 text-xs font-medium text-emerald-200 transition-colors hover:bg-[#15803D] hover:text-white disabled:opacity-50"
              >
                {busyAction === `receipt-email-${activeReceipt.id}`
                  ? 'Đang gửi email...'
                  : 'Gửi lại Biên lai Email'}
              </button>
            ) : null}
            <button
              type="button"
              data-testid="admin-receipt-modal-close-btn"
              onClick={onClose}
              className="whitespace-nowrap rounded-lg border border-white/20 px-3 py-1.5 text-xs text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
            >
              Đóng (Esc)
            </button>
          </div>
        </div>

        {/* Receipt Switcher Strip when order has multiple receipts (e.g. Sale + Refund Voucher) */}
        {receipts.length > 1 ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-white/10 bg-[#17181C] px-5 py-2 text-xs print:hidden">
            <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-zinc-400">
              Chứng từ của đơn ({receipts.length}):
            </span>
            {receipts.map((rc) => {
              const active = rc.id === activeReceipt.id;
              return (
                <button
                  key={rc.id}
                  type="button"
                  onClick={() => setSelectedReceiptId(rc.id)}
                  className={`whitespace-nowrap rounded-lg border px-3 py-1 font-mono text-[11px] transition-colors ${
                    active
                      ? 'border-white bg-white font-bold text-[#111111]'
                      : 'border-white/15 bg-[#111214] text-zinc-300 hover:border-white/40 hover:text-white'
                  }`}
                >
                  {rc.receiptNumber} ·{' '}
                  {rc.receiptType === ReceiptType.REFUND_VOUCHER
                    ? 'Hoàn tiền'
                    : rc.receiptType === ReceiptType.COD_COLLECTED
                      ? 'Thu COD'
                      : 'Thanh toán'}
                </button>
              );
            })}
          </div>
        ) : null}

        {/* Auto-Fit Sheet Preview */}
        <div
          ref={viewportRef}
          data-testid="admin-receipt-modal-viewport"
          className="flex min-h-0 flex-1 flex-col items-center overflow-auto overscroll-contain bg-[#F6F6F7] px-3 py-2.5 sm:px-4 sm:py-3"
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
                    width: fitMetrics.isDesktopViewport ? `${ADMIN_DESKTOP_FIT_SHEET_WIDTH_PX}px` : '100%',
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
                    ? { width: `${ADMIN_DESKTOP_FIT_SHEET_WIDTH_PX}px` }
                    : undefined
              }
            >
          <article
            id="admin-tryvibe-receipt-sheet"
            data-testid="admin-tryvibe-receipt-sheet"
            className="mx-auto w-full max-w-[860px] rounded-xl border border-[#D4D4D0] bg-white p-2 text-[#111111] shadow-md sm:p-3 print:max-w-none print:rounded-none print:shadow-none"
          >
            <div className="rounded-lg border border-[#E5E5E3] px-3.5 py-3.5 sm:px-5 sm:py-4">
              {/* Brand & Legal Header */}
              <header className="flex flex-col justify-between gap-3.5 border-b border-[#D4D4D0] pb-3.5 md:flex-row md:items-start">
                <div className="flex items-center gap-3">
                  <div
                    aria-hidden="true"
                    className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[#111214] shadow-xs"
                  >
                    <span className="text-xl font-bold tracking-tight text-white">
                      TV
                    </span>
                  </div>
                  <div>
                    <p className="text-xl font-bold tracking-[0.04em] text-[#111111] sm:text-2xl">
                      TRYVIBE FASHION STORE
                    </p>
                    <p className="mt-0.5 text-[9.5px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
                      HỆ THỐNG BÁN LẺ &amp; BIÊN LAI ĐIỆN TỬ
                    </p>
                  </div>
                </div>

                <div className="text-left text-[10.5px] leading-snug text-[#111111] md:max-w-[385px] md:text-right">
                  <p className="text-[11.5px] font-bold uppercase tracking-[0.04em] text-[#111111]">
                    {viewModel.sellerName}
                  </p>
                  <p className="mt-0.5 text-[#666660]">Trụ sở: {viewModel.sellerAddress}</p>
                  <p className="text-[10px] text-[#666660]">
                    Hotline: 1900 6868 | Website: www.tryvibefashion.vn | Email: billing@tryvibefashion.vn
                  </p>

                  <div className="mt-2 inline-block rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-1.5 text-left md:text-right">
                    <p className="whitespace-nowrap font-mono text-[10px] tabular-nums">
                      <span className="text-[#666660]">Mã số thuế:</span>{' '}
                      <strong className="text-[#111111]">{viewModel.sellerTaxCode}</strong>
                    </p>
                    <p className="whitespace-nowrap font-mono text-[10px] tabular-nums">
                      <span className="text-[#666660]">Mã đơn hàng:</span>{' '}
                      <strong className="text-[#111111]">{viewModel.orderCode}</strong>
                    </p>
                    <p className="whitespace-nowrap font-mono text-[10px] tabular-nums">
                      <span className="text-[#666660]">Số biên lai:</span>{' '}
                      <strong className="text-[#111111]">{viewModel.receiptNumber}</strong>
                    </p>
                    <p className="whitespace-nowrap font-mono text-[10px] tabular-nums">
                      <span className="text-[#666660]">Ngày thanh toán:</span>{' '}
                      <strong className="text-[#111111]">
                        {formatReceiptDateTimeVi(viewModel.paidAtIso)}
                      </strong>
                    </p>
                    {isRefund && viewModel.parentReceiptNumber ? (
                      <p className="whitespace-nowrap font-mono text-[10px] tabular-nums text-[#C81E1E]">
                        <span>Tham chiếu biên lai gốc:</span>{' '}
                        <strong>{viewModel.parentReceiptNumber}</strong>
                      </p>
                    ) : null}
                  </div>
                </div>
              </header>

              {/* Title */}
              <div className="py-3 text-center">
                <h2 className="text-xl font-bold uppercase tracking-[0.04em] text-[#111111] sm:text-2xl">
                  {isRefund
                    ? 'BIÊN LAI HOÀN TIỀN & ĐIỀU CHỈNH GIAO DỊCH'
                    : 'BIÊN LAI BÁN HÀNG & CHỨNG TỪ THANH TOÁN'}
                </h2>
                <p className="mt-0.5 text-[11px] font-medium uppercase tracking-[0.16em] text-[#666660]">
                  {isRefund
                    ? 'CHỨNG TỪ XÁC NHẬN HOÀN TIỀN ĐIỆN TỬ'
                    : 'CHỨNG TỪ XÁC NHẬN THANH TOÁN ĐIỆN TỬ'}
                </p>
              </div>

              {/* Customer Info Box */}
              <section className="overflow-hidden rounded-lg border border-[#D4D4D0] bg-white">
                <div className="border-b border-[#D4D4D0] bg-[#F6F6F5] px-3.5 py-1.5 text-[11px] font-bold uppercase tracking-[0.08em] text-[#111111]">
                  THÔNG TIN KHÁCH HÀNG
                </div>
                <div className="divide-y divide-[#E5E5E3] text-[11.5px]">
                  <div className="grid grid-cols-1 divide-y divide-[#E5E5E3] sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                    <div className="flex items-baseline justify-between gap-3 px-3.5 py-1.5">
                      <span className="shrink-0 font-semibold text-[#666660]">
                        Khách hàng
                      </span>
                      <span
                        title={viewModel.buyerName}
                        className="max-w-[240px] truncate text-right font-semibold text-[#111111]"
                      >
                        {viewModel.buyerName}
                      </span>
                    </div>
                    <div className="flex items-baseline justify-between gap-3 px-3.5 py-1.5">
                      <span className="shrink-0 font-semibold text-[#666660]">
                        Số điện thoại
                      </span>
                      <span
                        data-testid="admin-receipt-buyer-phone"
                        className="whitespace-nowrap font-mono font-semibold tabular-nums text-[#111111]"
                      >
                        {viewModel.buyerPhone}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-col gap-0.5 px-3.5 py-1.5 sm:flex-row sm:items-baseline sm:justify-between">
                    <span className="shrink-0 font-semibold text-[#666660]">
                      Địa chỉ
                    </span>
                    <span
                      data-testid="admin-receipt-buyer-address"
                      title={viewModel.buyerAddress}
                      className="max-w-[540px] truncate text-[#111111] sm:text-right"
                    >
                      {viewModel.buyerAddress}
                    </span>
                  </div>

                  {viewModel.hasCorporateBuyer ? (
                    <>
                      <div className="flex flex-col gap-0.5 px-3.5 py-1.5 sm:flex-row sm:items-baseline sm:justify-between">
                        <span className="shrink-0 font-semibold text-[#666660]">
                          Đơn vị mua hàng
                        </span>
                        <span
                          title={viewModel.buyerCompanyName ?? ''}
                          className="max-w-[540px] truncate font-semibold text-[#111111] sm:text-right"
                        >
                          {viewModel.buyerCompanyName || '—'}
                        </span>
                      </div>
                      <div className="grid grid-cols-1 divide-y divide-[#E5E5E3] sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                        <div className="flex items-baseline justify-between gap-3 px-3.5 py-1.5">
                          <span className="shrink-0 font-semibold text-[#666660]">
                            Mã số thuế
                          </span>
                          <span className="whitespace-nowrap font-mono font-semibold tabular-nums text-[#111111]">
                            {viewModel.buyerTaxCode || '—'}
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between gap-3 px-3.5 py-1.5">
                          <span className="shrink-0 font-semibold text-[#666660]">
                            Email chứng từ
                          </span>
                          <span
                            title={viewModel.buyerEmail ?? ''}
                            className="max-w-[230px] truncate font-mono text-[10.5px] text-[#111111]"
                          >
                            {viewModel.buyerEmail || '—'}
                          </span>
                        </div>
                      </div>
                    </>
                  ) : viewModel.buyerEmail ? (
                    <div className="flex items-baseline justify-between gap-3 px-3.5 py-1.5">
                      <span className="shrink-0 font-semibold text-[#666660]">
                        Email nhận chứng từ
                      </span>
                      <span
                        title={viewModel.buyerEmail}
                        className="max-w-[320px] truncate font-mono text-[10.5px] text-[#111111]"
                      >
                        {viewModel.buyerEmail}
                      </span>
                    </div>
                  ) : null}

                  <div className="grid grid-cols-1 divide-y divide-[#E5E5E3] sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                    <div className="flex items-center justify-between gap-3 px-3.5 py-1.5">
                      <span className="shrink-0 leading-tight font-semibold text-[#666660]">
                        Hình thức thanh toán
                      </span>
                      <span className="min-w-0 text-right font-medium leading-snug text-[#111111]">
                        {formatPaymentMethodVi(viewModel.paymentMethod)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 px-3.5 py-1.5">
                      <span className="shrink-0 leading-tight font-semibold text-[#666660]">
                        Trạng thái giao dịch
                      </span>
                      <span
                        className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-bold tabular-nums ${
                          isRefund
                            ? 'border-[#B45309]/40 bg-amber-50 text-[#B45309]'
                            : 'border-[#15803D]/40 bg-emerald-50 text-[#15803D]'
                        }`}
                      >
                        {statusText}
                      </span>
                    </div>
                  </div>
                </div>
              </section>

              {/* Item Details Table */}
              <section className="mt-3.5 overflow-hidden rounded-lg border border-[#D4D4D0]">
                <div className="border-b border-[#D4D4D0] bg-[#F6F6F5] px-3.5 py-1.5 text-[11px] font-bold uppercase tracking-[0.08em] text-[#111111]">
                  CHI TIẾT SẢN PHẨM TRONG ĐƠN
                </div>
                <div className="w-full overflow-x-auto">
                  <table className="w-full border-collapse text-left text-[11.5px]">
                    <thead>
                      <tr className="border-b border-[#D4D4D0] bg-[#F6F6F7] text-[10.5px] font-semibold text-[#111111]">
                        <th className="w-10 whitespace-nowrap border-r border-[#E5E5E3] px-2 py-1.5 text-center">
                          STT
                        </th>
                        <th className="whitespace-nowrap border-r border-[#E5E5E3] px-2.5 py-1.5">
                          Mã SKU
                        </th>
                        <th className="min-w-[170px] border-r border-[#E5E5E3] px-2.5 py-1.5">
                          Tên sản phẩm / Dịch vụ
                        </th>
                        <th className="w-12 whitespace-nowrap border-r border-[#E5E5E3] px-2 py-1.5 text-center">
                          ĐVT
                        </th>
                        <th className="w-10 whitespace-nowrap border-r border-[#E5E5E3] px-2 py-1.5 text-center">
                          SL
                        </th>
                        <th className="whitespace-nowrap border-r border-[#E5E5E3] px-2.5 py-1.5 text-right">
                          Đơn giá
                        </th>
                        <th className="whitespace-nowrap px-2.5 py-1.5 text-right">
                          Thành tiền
                        </th>
                      </tr>
                    </thead>

                    {itemsList.length === 0 ? (
                      <tbody>
                        <tr>
                          <td
                            colSpan={7}
                            className="px-3.5 py-3 text-center text-xs text-[#666660]"
                          >
                            Giao dịch thanh toán theo đơn hàng #{viewModel.orderCode}
                          </td>
                        </tr>
                      </tbody>
                    ) : (
                      <>
                        <tbody
                          className={
                            itemsPag.totalPages > 1
                              ? 'divide-y divide-[#E5E5E3] print:hidden'
                              : 'divide-y divide-[#E5E5E3]'
                          }
                        >
                          {itemsPag.paginatedItems.map((item) => {
                            const fullText = item.variantMeta
                              ? `${item.description} (${item.variantMeta})`
                              : item.description;
                            return (
                              <tr key={`adm-scr-${item.lineNo}-${item.skuCode}`}>
                                <td className="whitespace-nowrap border-r border-[#E5E5E3] px-2 py-2 text-center font-mono tabular-nums text-[#666660]">
                                  {String(item.lineNo).padStart(2, '0')}
                                </td>
                                <td className="whitespace-nowrap border-r border-[#E5E5E3] px-2.5 py-2 font-mono text-[10.5px] font-medium tabular-nums">
                                  {item.skuCode}
                                </td>
                                <td className="border-r border-[#E5E5E3] px-2.5 py-2">
                                  <p
                                    title={fullText}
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

                        {itemsPag.totalPages > 1 ? (
                          <tbody className="hidden divide-y divide-[#E5E5E3] print:table-row-group">
                            {itemsList.map((item) => (
                              <tr key={`adm-prt-${item.lineNo}-${item.skuCode}`}>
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

                {itemsList.length > 10 ? (
                  <div className="print:hidden">
                    <PaginationBar
                      page={itemsPag.page}
                      pageSize={itemsPag.pageSize}
                      totalItems={itemsPag.totalItems}
                      onPageChange={itemsPag.setPage}
                      onPageSizeChange={itemsPag.setPageSize}
                      pageSizeOptions={itemsPag.pageSizeOptions}
                      itemLabel="dòng hàng"
                      compact
                    />
                  </div>
                ) : null}
              </section>

              {/* Zero-Discrepancy Payment Summary Box */}
              <div className="mt-3.5 flex justify-end">
                <section className="w-full max-w-md overflow-hidden rounded-lg border border-[#D4D4D0] bg-white text-[11.5px]">
                  <div className="border-b border-[#D4D4D0] bg-[#F6F6F5] px-3.5 py-1.5 text-[11px] font-bold uppercase tracking-[0.08em] text-[#111111]">
                    TỔNG HỢP THANH TOÁN
                  </div>
                  <div className="divide-y divide-[#E5E5E3]">
                    <div className="flex items-center justify-between gap-3 px-3.5 py-1.5">
                      <span className="text-[#666660]">Cộng tiền hàng</span>
                      <span className="whitespace-nowrap font-mono font-medium tabular-nums">
                        {FORMAT_VND(viewModel.grossItemsSubtotalVnd)}
                      </span>
                    </div>
                    {viewModel.discountTotalVnd > 0 ? (
                      <div className="flex items-center justify-between gap-3 px-3.5 py-1.5">
                        <span className="text-[#666660]">Chiết khấu ưu đãi</span>
                        <span className="whitespace-nowrap font-mono font-medium tabular-nums text-[#15803D]">
                          -{FORMAT_VND(viewModel.discountTotalVnd)}
                        </span>
                      </div>
                    ) : null}
                    <div className="flex items-center justify-between gap-3 px-3.5 py-1.5">
                      <span className="text-[#666660]">Phí vận chuyển</span>
                      <span className="whitespace-nowrap font-mono font-medium tabular-nums">
                        {FORMAT_VND(viewModel.shippingFeeVnd)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 bg-[#F6F6F7] px-3.5 py-1.5 text-[10.5px]">
                      <span className="text-[#666660]">Trong đó giá trước thuế</span>
                      <span className="whitespace-nowrap font-mono tabular-nums text-[#666660]">
                        {FORMAT_VND(viewModel.netBeforeVatVnd)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 bg-[#F6F6F7] px-3.5 py-1.5 text-[10.5px]">
                      <span className="text-[#666660]">
                        Thuế GTGT đã bao gồm ({viewModel.vatRatePct}%)
                      </span>
                      <span className="whitespace-nowrap font-mono tabular-nums text-[#666660]">
                        {FORMAT_VND(viewModel.vatAmountVnd)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 bg-[#F6F6F5] px-3.5 py-2 text-[13px] font-bold text-[#111111]">
                      <span>
                        {isRefund
                          ? 'TỔNG TIỀN HOÀN TRẢ'
                          : 'TỔNG CỘNG THANH TOÁN'}
                      </span>
                      <span className="whitespace-nowrap font-mono text-[15px] font-extrabold tabular-nums">
                        {FORMAT_VND(viewModel.grandTotalVnd)}
                      </span>
                    </div>
                    <div className="px-3.5 py-2 text-[11px] leading-snug text-[#111111]">
                      <span className="text-[#666660]">Số tiền bằng chữ: </span>
                      <strong>{viewModel.amountInWordsVi}</strong>
                    </div>
                  </div>
                </section>
              </div>

              {/* Footer: QR + TV-HMAC | Signatures + Red Circular Stamp */}
              <footer className="mt-4 grid gap-4 border-t border-[#D4D4D0] pt-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
                <div className="flex items-start gap-3">
                  <svg
                    viewBox={`0 0 ${qrTotalModules} ${qrTotalModules}`}
                    width={86}
                    height={86}
                    role="img"
                    aria-label={`Mã QR xác thực ${viewModel.receiptNumber}`}
                    shapeRendering="crispEdges"
                    className="shrink-0 rounded-lg border border-[#D4D4D0] bg-white p-1 shadow-xs"
                  >
                    <rect width={qrTotalModules} height={qrTotalModules} fill="#FFFFFF" />
                    {qrMatrix.modules.map((row, r) =>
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
                  <div className="min-w-0 space-y-1 text-[10.5px]">
                    <p className="text-[11px] font-bold uppercase tracking-[0.06em] text-[#111111]">
                      QUÉT MÃ TRA CỨU BIÊN LAI &amp; XÁC THỰC ĐIỆN TỬ
                    </p>
                    <p className="text-[#666660]">Mã tra cứu xác thực điện tử:</p>
                    <code className="inline-block rounded border border-[#D4D4D0] bg-[#F6F6F5] px-2 py-0.5 font-mono text-[10.5px] font-bold text-[#111111]">
                      {viewModel.verificationShortCode}
                    </code>
                    <p className="pt-0.5 text-[10px] leading-snug text-[#666660]">
                      Biên lai hợp lệ ghi nhận giao dịch tại hệ thống TryVibe Fashion Store.
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2 text-center text-[10.5px]">
                  <div className="flex flex-col justify-between">
                    <div>
                      <p className="font-bold text-[#111111]">Người mua hàng</p>
                      <p className="text-[9.5px] text-[#666660]">Khách nhận hàng</p>
                    </div>
                    <div className="mt-5 border-t border-[#D4D4D0] pt-1">
                      <p className="text-[9.5px] italic text-[#666660]">
                        Xác nhận giao dịch điện tử
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-col justify-between">
                    <div>
                      <p className="font-bold text-[#111111]">Người lập phiếu</p>
                      <p className="text-[9.5px] text-[#666660]">Thu ngân / Hệ thống</p>
                    </div>
                    <div className="mt-5 border-t border-[#D4D4D0] pt-1">
                      <p className="font-semibold text-[#111111]">
                        {viewModel.cashierDisplayName}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-col items-center justify-between">
                    <div>
                      <p className="font-bold text-[#111111]">Đại diện</p>
                      <p className="text-[9.5px] text-[#666660]">TryVibe Fashion Store</p>
                    </div>
                    <div className="my-0.5 scale-90">
                      <svg
                        viewBox="0 0 140 140"
                        width={104}
                        height={104}
                        role="img"
                        aria-label={`Dấu mộc điện tử ${stampCenterText}`}
                        className="-rotate-6 select-none"
                      >
                        <defs>
                          <path id="adm-tv-top-arc" d="M 21,70 A 49,49 0 1,1 119,70" />
                          <path id="adm-tv-bot-arc" d="M 119,70 A 49,49 0 1,1 21,70" />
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
                        <text fill="#C81E1E" fontSize="7.4" fontWeight="700" letterSpacing="1.1">
                          <textPath href="#adm-tv-top-arc" startOffset="50%" textAnchor="middle">
                            TRYVIBE FASHION STORE
                          </textPath>
                        </text>
                        <text fill="#C81E1E" fontSize="6.8" fontWeight="700" letterSpacing="1.1">
                          <textPath href="#adm-tv-bot-arc" startOffset="50%" textAnchor="middle">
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
                          {stampCenterText}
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
                          {stampSubText}
                        </text>
                      </svg>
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
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}
