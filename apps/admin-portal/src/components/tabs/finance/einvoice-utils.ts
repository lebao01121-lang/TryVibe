'use client';

import {
  EInvoiceKind,
  EInvoiceProvider,
  EInvoiceStatus,
  ReceiptType,
} from '@atelier/contracts';
import {
  formatDateTimeVi as formatDateTimeViBase,
  formatVnd,
} from '@/lib/admin-format';
import { getStorefrontBaseUrl } from '@/lib/api-client';

export { getStorefrontBaseUrl };

export const FORMAT_VND = (amount: number): string => formatVnd(amount);

export function formatDateTimeVi(iso: string | null | undefined): string {
  return formatDateTimeViBase(iso, { variant: 'withSeconds' });
}

export interface FinanceNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export function buildPublicReceiptVerifyUrl(
  publicVerifyToken: string,
  explicitUrl?: string | null,
): string {
  if (explicitUrl && /^https?:\/\//i.test(explicitUrl.trim())) {
    return explicitUrl.trim();
  }
  return `${getStorefrontBaseUrl()}/bien-lai/${encodeURIComponent(publicVerifyToken)}`;
}

export const RECEIPT_TYPE_META: Record<
  ReceiptType,
  { label: string; lightCls: string; darkCls: string }
> = {
  [ReceiptType.PAYMENT]: {
    label: 'Thanh toán',
    lightCls: 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]',
    darkCls: 'border-emerald-500/45 bg-emerald-950/55 text-emerald-300',
  },
  [ReceiptType.COD_COLLECTED]: {
    label: 'Thu hộ COD',
    lightCls: 'border-[#B45309]/35 bg-[#FFFBEB] text-[#B45309]',
    darkCls: 'border-amber-500/45 bg-amber-950/50 text-amber-300',
  },
  [ReceiptType.REFUND_VOUCHER]: {
    label: 'Hoàn tiền',
    lightCls: 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]',
    darkCls: 'border-rose-500/45 bg-rose-950/55 text-rose-300',
  },
};

export const EINVOICE_KIND_META: Record<
  EInvoiceKind,
  { label: string; shortLabel: string; lightCls: string; darkCls: string }
> = {
  [EInvoiceKind.ORIGINAL]: {
    label: 'Hóa đơn gốc',
    shortLabel: 'HĐ Gốc',
    lightCls: 'border-[#D4D4D0] bg-[#F6F6F5] text-[#111111]',
    darkCls: 'border-white/20 bg-white/10 text-[#F4F4F5]',
  },
  [EInvoiceKind.ADJUSTMENT_DECREASE]: {
    label: 'Điều chỉnh giảm',
    shortLabel: 'ĐC Giảm',
    lightCls: 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]',
    darkCls: 'border-rose-500/45 bg-rose-950/55 text-rose-300',
  },
  [EInvoiceKind.ADJUSTMENT_INCREASE]: {
    label: 'Điều chỉnh tăng',
    shortLabel: 'ĐC Tăng',
    lightCls: 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8]',
    darkCls: 'border-sky-500/45 bg-sky-950/55 text-sky-300',
  },
  [EInvoiceKind.REPLACEMENT]: {
    label: 'Hóa đơn thay thế',
    shortLabel: 'Thay thế',
    lightCls: 'border-[#B45309]/35 bg-[#FFFBEB] text-[#B45309]',
    darkCls: 'border-amber-500/45 bg-amber-950/50 text-amber-300',
  },
};

export const EINVOICE_STATUS_META: Record<
  EInvoiceStatus,
  { label: string; lightCls: string; darkCls: string }
> = {
  [EInvoiceStatus.REQUESTED]: {
    label: 'Khách yêu cầu VAT',
    lightCls: 'border-[#B45309]/35 bg-[#FFFBEB] text-[#B45309]',
    darkCls: 'border-amber-500/40 bg-amber-950/50 text-amber-300',
  },
  [EInvoiceStatus.DRAFT]: {
    label: 'Bản nháp',
    lightCls: 'border-[#D4D4D0] bg-[#F6F6F5] text-[#666660]',
    darkCls: 'border-white/15 bg-white/5 text-[#A1A1AA]',
  },
  [EInvoiceStatus.ISSUED_XML]: {
    label: 'Đã tạo XML TT 78',
    lightCls: 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8]',
    darkCls: 'border-sky-500/45 bg-sky-950/55 text-sky-300',
  },
  [EInvoiceStatus.CQT_SIGNED]: {
    label: 'CQT Đã cấp mã',
    lightCls: 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]',
    darkCls: 'border-emerald-500/45 bg-emerald-950/55 text-emerald-300',
  },
  [EInvoiceStatus.SENT_TO_BUYER]: {
    label: 'Đã gửi người mua',
    lightCls: 'border-[#15803D]/45 bg-[#ECFDF5] text-[#15803D]',
    darkCls: 'border-emerald-400/50 bg-emerald-950/75 text-emerald-200',
  },
  [EInvoiceStatus.ADJUSTED]: {
    label: 'Đã điều chỉnh',
    lightCls: 'border-[#B45309]/40 bg-[#FFFBEB] text-[#B45309]',
    darkCls: 'border-amber-400/45 bg-amber-950/60 text-amber-200',
  },
  [EInvoiceStatus.REPLACED]: {
    label: 'Đã thay thế',
    lightCls: 'border-[#B45309]/45 bg-[#FFFBEB] text-[#B45309]',
    darkCls: 'border-amber-400/50 bg-amber-950/60 text-amber-200',
  },
  [EInvoiceStatus.CANCELLED]: {
    label: 'Đã hủy (04/SS)',
    lightCls: 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]',
    darkCls: 'border-rose-500/45 bg-rose-950/55 text-rose-300',
  },
};

export const EINVOICE_PROVIDER_LABEL: Record<EInvoiceProvider, string> = {
  [EInvoiceProvider.SANDBOX_LOCAL]: 'Ký số nội bộ chuẩn Thông tư 78',
  [EInvoiceProvider.MISA_MEINVOICE]: 'MISA meInvoice',
  [EInvoiceProvider.VNPT_INVOICE]: 'VNPT Invoice',
  [EInvoiceProvider.VIETTEL_SINVOICE]: 'Viettel S-Invoice',
};

const PAYMENT_METHOD_LABEL_VI: Readonly<Record<string, string>> = {
  VIETQR: 'Chuyển khoản VietQR',
  SEPAY: 'Chuyển khoản SePay',
  VNPAY: 'Cổng VNPay',
  MOMO: 'Ví MoMo',
  PAYOS: 'Cổng PayOS',
  COD: 'Tiền mặt COD',
  CASH: 'Tiền mặt tại quầy',
  POS_CARD: 'Quẹt thẻ tại quầy',
  CARD: 'Thẻ ngân hàng',
  BANK_TRANSFER: 'Chuyển khoản ngân hàng',
};

export function formatPaymentMethodVi(
  method: string | null | undefined,
): string {
  const key = String(method ?? '')
    .trim()
    .toUpperCase();
  if (!key) return 'Chuyển khoản VietQR';
  return PAYMENT_METHOD_LABEL_VI[key] ?? method ?? key;
}

export function formatInvoiceDisplayNo(
  symbol: string,
  invoiceNumber: string | null | undefined,
): string {
  if (!invoiceNumber) {
    return `${symbol} · Chưa cấp số`;
  }
  return `${symbol}-${invoiceNumber.padStart(8, '0')}`;
}
