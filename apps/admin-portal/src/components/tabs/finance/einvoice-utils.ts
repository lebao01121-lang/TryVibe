'use client';

import {
  EInvoiceKind,
  EInvoiceProvider,
  EInvoiceStatus,
  ReceiptType,
} from '@atelier/contracts';

export interface FinanceNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export const FORMAT_VND = (amount: number): string => {
  const rounded = Math.round(amount);
  const sign = rounded < 0 ? '-' : '';
  return `${sign}${new Intl.NumberFormat('vi-VN').format(Math.abs(rounded))}₫`;
};

export function formatDateTimeVi(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 19);
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(d);
}

export function getStorefrontBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_STOREFRONT_URL?.trim().replace(
    /\/+$/,
    '',
  );
  if (typeof window !== 'undefined') {
    const host = window.location.hostname;
    const isLocal = host === 'localhost' || host === '127.0.0.1';
    if (!configured) {
      return isLocal ? `http://${host}:3000` : 'http://127.0.0.1:3000';
    }
    if (isLocal) {
      try {
        const parsed = new URL(configured);
        if (
          parsed.hostname === 'localhost' ||
          parsed.hostname === '127.0.0.1'
        ) {
          parsed.hostname = host;
          return parsed.toString().replace(/\/+$/, '');
        }
      } catch {
        // Keep configured URL as-is
      }
    }
    return configured;
  }
  return configured || 'http://127.0.0.1:3000';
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
    lightCls: 'border-[#2E6B47]/35 bg-[#EBF9F1] text-[#1E4B32]',
    darkCls: 'border-emerald-500/45 bg-emerald-950/55 text-emerald-300',
  },
  [ReceiptType.COD_COLLECTED]: {
    label: 'Thu hộ COD',
    lightCls: 'border-[#D9822B]/45 bg-[#FFF6E5] text-[#9A5B13]',
    darkCls: 'border-amber-500/45 bg-amber-950/50 text-amber-300',
  },
  [ReceiptType.REFUND_VOUCHER]: {
    label: 'Hoàn tiền',
    lightCls: 'border-[#8B2E2E]/40 bg-[#FFF5F4] text-[#8B2E2E]',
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
    lightCls: 'border-[#B08A4A]/45 bg-[#F4EBDA] text-[#5C431C]',
    darkCls: 'border-[#EBCF8F]/40 bg-[#2C2015] text-[#EBCF8F]',
  },
  [EInvoiceKind.ADJUSTMENT_DECREASE]: {
    label: 'Điều chỉnh giảm',
    shortLabel: 'ĐC Giảm',
    lightCls: 'border-[#8B2E2E]/40 bg-[#FFF5F4] text-[#8B2E2E]',
    darkCls: 'border-rose-500/45 bg-rose-950/55 text-rose-300',
  },
  [EInvoiceKind.ADJUSTMENT_INCREASE]: {
    label: 'Điều chỉnh tăng',
    shortLabel: 'ĐC Tăng',
    lightCls: 'border-[#2E5A8B]/40 bg-[#F2F7FC] text-[#1E4066]',
    darkCls: 'border-sky-500/45 bg-sky-950/55 text-sky-300',
  },
  [EInvoiceKind.REPLACEMENT]: {
    label: 'Hóa đơn thay thế',
    shortLabel: 'Thay thế',
    lightCls: 'border-[#D9822B]/45 bg-[#FFF6E5] text-[#9A5B13]',
    darkCls: 'border-amber-500/45 bg-amber-950/50 text-amber-300',
  },
};

export const EINVOICE_STATUS_META: Record<
  EInvoiceStatus,
  { label: string; lightCls: string; darkCls: string }
> = {
  [EInvoiceStatus.REQUESTED]: {
    label: 'Khách yêu cầu VAT',
    lightCls: 'border-[#D9822B]/40 bg-[#FFF6E5] text-[#9A5B13]',
    darkCls: 'border-amber-500/40 bg-amber-950/50 text-amber-300',
  },
  [EInvoiceStatus.DRAFT]: {
    label: 'Bản nháp',
    lightCls: 'border-[#7A6A5B]/35 bg-[#F4EBDA]/70 text-[#5C4B41]',
    darkCls: 'border-[#B08A4A]/35 bg-[#231912] text-[#DFD2C2]',
  },
  [EInvoiceStatus.ISSUED_XML]: {
    label: 'Đã tạo XML TT 78',
    lightCls: 'border-[#2E5A8B]/40 bg-[#F2F7FC] text-[#1E4066]',
    darkCls: 'border-sky-500/45 bg-sky-950/55 text-sky-300',
  },
  [EInvoiceStatus.CQT_SIGNED]: {
    label: 'CQT Đã cấp mã',
    lightCls: 'border-[#2E6B47]/40 bg-[#EBF9F1] text-[#1E4B32]',
    darkCls: 'border-emerald-500/45 bg-emerald-950/55 text-emerald-300',
  },
  [EInvoiceStatus.SENT_TO_BUYER]: {
    label: 'Đã gửi người mua',
    lightCls: 'border-[#2E6B47]/50 bg-[#E1F5EA] text-[#153D26]',
    darkCls: 'border-emerald-400/50 bg-emerald-950/75 text-emerald-200',
  },
  [EInvoiceStatus.ADJUSTED]: {
    label: 'Đã điều chỉnh',
    lightCls: 'border-[#B08A4A]/55 bg-[#FFF8EB] text-[#8A5A12]',
    darkCls: 'border-[#EBCF8F]/45 bg-[#332515] text-[#EBCF8F]',
  },
  [EInvoiceStatus.REPLACED]: {
    label: 'Đã thay thế',
    lightCls: 'border-[#D9822B]/50 bg-[#FFF6E5] text-[#8A5A12]',
    darkCls: 'border-amber-400/50 bg-amber-950/60 text-amber-200',
  },
  [EInvoiceStatus.CANCELLED]: {
    label: 'Đã hủy (04/SS)',
    lightCls: 'border-[#8B2E2E]/45 bg-[#FFF5F4] text-[#8B2E2E]',
    darkCls: 'border-rose-500/45 bg-rose-950/55 text-rose-300',
  },
};

export const EINVOICE_PROVIDER_LABEL: Record<EInvoiceProvider, string> = {
  [EInvoiceProvider.SANDBOX_LOCAL]: 'SANDBOX_LOCAL (Ký nội bộ TT 78)',
  [EInvoiceProvider.MISA_MEINVOICE]: 'MISA meInvoice',
  [EInvoiceProvider.VNPT_INVOICE]: 'VNPT Invoice',
  [EInvoiceProvider.VIETTEL_SINVOICE]: 'Viettel S-Invoice',
};

export function formatInvoiceDisplayNo(
  symbol: string,
  invoiceNumber: string | null | undefined,
): string {
  if (!invoiceNumber) {
    return `${symbol} · Chưa cấp số`;
  }
  return `${symbol}-${invoiceNumber.padStart(8, '0')}`;
}
