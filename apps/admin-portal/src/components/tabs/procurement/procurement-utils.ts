'use client';

import {
  AsnStatus,
  InboundMode,
  PurchaseOrderStatus,
  RfqStatus,
  RtvStatus,
  SupplierInvoiceMatchStatus,
  SupplierKycStatus,
  SupplierPayableStatus,
  SupplierSlaTier,
  SupplierStatementStatus,
  SupplierTaxType,
  type PurchaseOrderDTO,
  type SupplierDTO,
  type SupplierPayableDTO,
} from '@atelier/contracts';

export const VN_VIETQR_BANKS = [
  { bin: '970436', code: 'VCB', name: 'Vietcombank' },
  { bin: '970407', code: 'TCB', name: 'Techcombank' },
  { bin: '970422', code: 'MB', name: 'MB Bank' },
  { bin: '970416', code: 'ACB', name: 'ACB' },
  { bin: '970418', code: 'BIDV', name: 'BIDV' },
  { bin: '970415', code: 'ICB', name: 'VietinBank' },
  { bin: '970432', code: 'VPB', name: 'VPBank' },
  { bin: '970423', code: 'TPB', name: 'TPBank' },
  { bin: '970403', code: 'STB', name: 'Sacombank' },
  { bin: '970405', code: 'VBA', name: 'Agribank' },
  { bin: '970441', code: 'VIB', name: 'VIB' },
  { bin: '970437', code: 'HDB', name: 'HDBank' },
] as const;

export const SUPPLIER_TAX_TYPE_BADGES: Record<
  SupplierTaxType,
  { label: string; shortLabel: string; cls: string }
> = {
  [SupplierTaxType.VAT_ENTERPRISE]: {
    label: 'Doanh nghiệp xuất VAT (PDF/XML)',
    shortLabel: 'DN VAT',
    cls: 'border-[#2E5A8B]/45 bg-[#F2F7FC] text-[#1E4066]',
  },
  [SupplierTaxType.HOUSEHOLD_WORKSHOP]: {
    label: 'Xưởng gia công / Hộ KD (Bảng kê Zalo)',
    shortLabel: 'Xưởng / Hộ KD',
    cls: 'border-[#B08A4A]/50 bg-[#FFF8EB] text-[#8A5A12]',
  },
};

export const INBOUND_MODE_BADGES: Record<
  InboundMode,
  { label: string; cls: string }
> = {
  [InboundMode.PLANNED_PO]: {
    label: 'Đặt xưởng (Planned PO)',
    cls: 'border-[#1C1410]/25 bg-[#FBF7EF] text-[#1C1410]',
  },
  [InboundMode.DIRECT_GRN]: {
    label: 'Lấy sỉ nhập thẳng (Quick GRN)',
    cls: 'border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32]',
  },
};

export interface ExtendedSupplier extends SupplierDTO {
  isActive?: boolean;
}

export interface ExtendedPurchaseOrder
  extends Omit<PurchaseOrderDTO, 'status'> {
  status: string;
  cancelReason?: string | null;
  cancelledAt?: string | null;
  supplierRejectionReason?: string | null;
  rejectionReason?: string | null;
  proposedDeliveryDate?: string | null;
  rejectedAt?: string | null;
}

export interface ExtendedPayable extends SupplierPayableDTO {
  poNumber?: string | null;
  grnNumber?: string | null;
  bankReference?: string | null;
  paymentReference?: string | null;
  paidAt?: string | null;
  settlementNote?: string | null;
  note?: string | null;
}

export const FORMAT_VND = (amount: number): string =>
  `${new Intl.NumberFormat('vi-VN').format(Math.round(amount))}₫`;

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 16);
  }
}

export const PO_STATUS_BADGES: Record<string, { label: string; cls: string }> =
  {
    [PurchaseOrderStatus.NHAP_AI]: {
      label: 'NHAP_AI · Đề xuất AI chờ duyệt',
      cls: 'border-[#B08A4A] bg-[#1C1410] text-[#EBCF8F]',
    },
    [PurchaseOrderStatus.PO_DRAFT]: {
      label: 'PO_DRAFT · Nháp đơn đặt xưởng',
      cls: 'border-[#7A6A5B]/35 bg-[#F4EBDA] text-[#5C4B41]',
    },
    [PurchaseOrderStatus.PO_SENT_ZALO]: {
      label: 'PO_SENT_ZALO · Đã gửi Zalo xưởng',
      cls: 'border-[#D9822B]/45 bg-[#FFF6E5] text-[#9A5B13]',
    },
    [PurchaseOrderStatus.CHO_NCC_XAC_NHAN]: {
      label: 'Chờ xưởng chốt qua Zalo',
      cls: 'border-[#D9822B]/45 bg-[#FFF6E5] text-[#9A5B13]',
    },
    [PurchaseOrderStatus.PO_CONFIRMED]: {
      label: 'PO_CONFIRMED · Đã chốt đơn nội bộ',
      cls: 'border-[#2E5A8B]/45 bg-[#F2F7FC] text-[#1E4066] font-semibold',
    },
    [PurchaseOrderStatus.PARTIAL_GRN]: {
      label: 'PARTIAL_GRN · Đã nhập kho một phần',
      cls: 'border-[#B08A4A]/55 bg-[#FFF8EB] text-[#8A5A12]',
    },
    [PurchaseOrderStatus.COMPLETED]: {
      label: 'COMPLETED · Hoàn tất nhập kho',
      cls: 'border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32] font-semibold',
    },
    [PurchaseOrderStatus.NEGOTIATING]: {
      label: 'NEGOTIATING · Đang thương lượng',
      cls: 'border-[#8A5A12]/50 bg-[#FFF4DC] text-[#8A5A12] font-semibold',
    },
    [PurchaseOrderStatus.NCC_DA_XAC_NHAN]: {
      label: 'NCC đã xác nhận',
      cls: 'border-[#2E5A8B]/40 bg-[#F2F7FC] text-[#1E4066]',
    },
    [PurchaseOrderStatus.PARTIALLY_SHIPPED]: {
      label: 'PARTIALLY_SHIPPED · Đang giao từng đợt',
      cls: 'border-sky-600/40 bg-sky-50 text-sky-900',
    },
    [PurchaseOrderStatus.IN_TRANSIT]: {
      label: 'IN_TRANSIT · Đang vận chuyển ASN',
      cls: 'border-sky-700/45 bg-sky-50 text-sky-950 font-semibold',
    },
    [PurchaseOrderStatus.HOAN_TAT_MOT_PHAN]: {
      label: 'Nhập một phần',
      cls: 'border-[#B08A4A]/55 bg-[#FFF8EB] text-[#8A5A12]',
    },
    [PurchaseOrderStatus.HOAN_TAT]: {
      label: 'Hoàn tất nhập kho',
      cls: 'border-[#2E6B47]/40 bg-[#F2FBF6] text-[#1E4B32]',
    },
    [PurchaseOrderStatus.MATCHING_3WAY]: {
      label: 'MATCHING_3WAY · Đang đối chiếu 3 chiều',
      cls: 'border-indigo-500/40 bg-indigo-50 text-indigo-900',
    },
    [PurchaseOrderStatus.AP_APPROVED]: {
      label: 'AP_APPROVED · Đã duyệt thanh toán',
      cls: 'border-[#2E6B47]/55 bg-[#EBF9F1] text-[#1E4B32] font-semibold',
    },
    [PurchaseOrderStatus.VARIANCE_HOLD]: {
      label: 'VARIANCE_HOLD · Treo lệch 3 chiều',
      cls: 'border-[#8B2E2E]/50 bg-[#FFF5F4] text-[#8B2E2E] font-semibold',
    },
    [PurchaseOrderStatus.DA_HUY]: {
      label: 'Đã hủy',
      cls: 'border-[#7A6A5B]/35 bg-[#F4EBDA]/60 text-[#5C4B41]',
    },
    [PurchaseOrderStatus.CANCELLED]: {
      label: 'Đã hủy',
      cls: 'border-[#7A6A5B]/35 bg-[#F4EBDA]/60 text-[#5C4B41]',
    },
    [PurchaseOrderStatus.SUPPLIER_REJECTED]: {
      label: 'NCC từ chối · Cần xử lý',
      cls: 'border-[#8B2E2E]/45 bg-[#FFF5F4] text-[#8B2E2E] font-semibold',
    },
  };

export const SLA_TIER_STYLE: Record<
  SupplierSlaTier,
  { label: string; cls: string }
> = {
  [SupplierSlaTier.A]: {
    label: 'Tier A · Xuất sắc',
    cls: 'border-[#2E6B47]/50 bg-[#EBF9F1] text-[#1E4B32]',
  },
  [SupplierSlaTier.B]: {
    label: 'Tier B · Tốt',
    cls: 'border-[#B08A4A]/50 bg-[#FFF8EB] text-[#8A5A12]',
  },
  [SupplierSlaTier.C]: {
    label: 'Tier C · Cần cải thiện',
    cls: 'border-[#D9822B]/50 bg-[#FFF6E5] text-[#9A5B13]',
  },
  [SupplierSlaTier.D]: {
    label: 'Tier D · Cảnh báo SLA',
    cls: 'border-[#8B2E2E]/50 bg-[#FFF5F4] text-[#8B2E2E]',
  },
};

export const KYC_STATUS_STYLE: Record<SupplierKycStatus, string> = {
  [SupplierKycStatus.PENDING]:
    'border-[#D9822B]/40 bg-[#FFF6E5] text-[#9A5B13]',
  [SupplierKycStatus.SUBMITTED]:
    'border-[#2E5A8B]/40 bg-[#F2F7FC] text-[#1E4066]',
  [SupplierKycStatus.VERIFIED]:
    'border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32]',
  [SupplierKycStatus.REJECTED]:
    'border-[#8B2E2E]/45 bg-[#FFF5F4] text-[#8B2E2E]',
  [SupplierKycStatus.SUSPENDED]:
    'border-[#8B2E2E] bg-[#8B2E2E] text-white',
};

export const RFQ_STATUS_STYLE: Record<RfqStatus, string> = {
  [RfqStatus.DRAFT]: 'border-[#7A6A5B]/35 bg-[#F4EBDA] text-[#5C4B41]',
  [RfqStatus.RFQ_OPEN]: 'border-[#2E5A8B]/45 bg-[#F2F7FC] text-[#1E4066]',
  [RfqStatus.QUOTING]: 'border-[#B08A4A]/50 bg-[#FFF8EB] text-[#8A5A12]',
  [RfqStatus.RFQ_AWARDED]: 'border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32]',
  [RfqStatus.CLOSED]: 'border-[#1C1410]/30 bg-[#1C1410] text-[#EBCF8F]',
  [RfqStatus.CANCELLED]: 'border-[#8B2E2E]/40 bg-[#FFF5F4] text-[#8B2E2E]',
};

export const ASN_STATUS_STYLE: Record<AsnStatus, string> = {
  [AsnStatus.DRAFT]: 'border-[#7A6A5B]/35 bg-[#F4EBDA] text-[#5C4B41]',
  [AsnStatus.DISPATCHED]: 'border-[#2E5A8B]/45 bg-[#F2F7FC] text-[#1E4066]',
  [AsnStatus.IN_TRANSIT]: 'border-sky-600/45 bg-sky-50 text-sky-900',
  [AsnStatus.ARRIVED]: 'border-[#B08A4A]/55 bg-[#FFF8EB] text-[#8A5A12]',
  [AsnStatus.RECEIVED]: 'border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32]',
  [AsnStatus.CANCELLED]: 'border-[#8B2E2E]/40 bg-[#FFF5F4] text-[#8B2E2E]',
};

export const MATCH_STATUS_STYLE: Record<SupplierInvoiceMatchStatus, string> = {
  [SupplierInvoiceMatchStatus.PENDING_MATCH]:
    'border-[#D9822B]/45 bg-[#FFF6E5] text-[#9A5B13]',
  [SupplierInvoiceMatchStatus.MATCHED]:
    'border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32]',
  [SupplierInvoiceMatchStatus.AP_APPROVED]:
    'border-[#2E6B47]/55 bg-[#1E4B32] text-white',
  [SupplierInvoiceMatchStatus.VARIANCE_HOLD]:
    'border-[#8B2E2E]/50 bg-[#FFF5F4] text-[#8B2E2E] font-semibold',
  [SupplierInvoiceMatchStatus.REJECTED]:
    'border-[#8B2E2E] bg-[#8B2E2E] text-white',
};

export const RTV_STATUS_STYLE: Record<RtvStatus, string> = {
  [RtvStatus.DRAFT]: 'border-[#7A6A5B]/35 bg-[#F4EBDA] text-[#5C4B41]',
  [RtvStatus.APPROVED]: 'border-[#2E5A8B]/45 bg-[#F2F7FC] text-[#1E4066]',
  [RtvStatus.SHIPPED]: 'border-[#B08A4A]/55 bg-[#FFF8EB] text-[#8A5A12]',
  [RtvStatus.SHIPPED_TO_VENDOR]: 'border-[#B08A4A]/55 bg-[#FFF8EB] text-[#8A5A12]',
  [RtvStatus.SUPPLIER_ACKNOWLEDGED]:
    'border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32]',
  [RtvStatus.CREDITED]: 'border-[#1C1410]/30 bg-[#1C1410] text-[#EBCF8F]',
  [RtvStatus.SETTLED]: 'border-[#1C1410]/30 bg-[#1C1410] text-[#EBCF8F]',
  [RtvStatus.CANCELLED]: 'border-[#8B2E2E]/40 bg-[#FFF5F4] text-[#8B2E2E]',
};

export const PAYABLE_STATUS_STYLE: Record<string, string> = {
  [SupplierPayableStatus.UNPAID]:
    'border-[#D9822B]/45 bg-[#FFF6E5] text-[#9A5B13]',
  [SupplierPayableStatus.PENDING_RECONCILE]:
    'border-[#B08A4A]/45 bg-[#FFF8EB] text-[#8A5A12]',
  [SupplierPayableStatus.PENDING_MATCH]:
    'border-[#B08A4A]/45 bg-[#FFF8EB] text-[#8A5A12]',
  [SupplierPayableStatus.AP_APPROVED]:
    'border-[#2E5A8B]/45 bg-[#F2F7FC] text-[#1E4066]',
  [SupplierPayableStatus.APPROVED]:
    'border-[#2E5A8B]/45 bg-[#F2F7FC] text-[#1E4066]',
  [SupplierPayableStatus.VARIANCE_HOLD]:
    'border-[#8B2E2E]/50 bg-[#FFF5F4] text-[#8B2E2E] font-semibold',
  [SupplierPayableStatus.PARTIALLY_PAID]:
    'border-sky-600/45 bg-sky-50 text-sky-900 font-semibold',
  [SupplierPayableStatus.OVERDUE]:
    'border-[#8B2E2E] bg-[#8B2E2E] text-white font-semibold',
  [SupplierPayableStatus.DISPUTED]:
    'border-[#8B2E2E]/50 bg-[#FFF5F4] text-[#8B2E2E]',
  [SupplierPayableStatus.PAID]:
    'border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32] font-semibold',
};

export const STATEMENT_STATUS_STYLE: Record<SupplierStatementStatus, string> = {
  [SupplierStatementStatus.DRAFT]:
    'border-[#7A6A5B]/35 bg-[#F4EBDA] text-[#5C4B41]',
  [SupplierStatementStatus.ISSUED]:
    'border-[#2E5A8B]/45 bg-[#F2F7FC] text-[#1E4066]',
  [SupplierStatementStatus.SUPPLIER_CONFIRMED]:
    'border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32] font-semibold',
  [SupplierStatementStatus.DISPUTED]:
    'border-[#8B2E2E]/50 bg-[#FFF5F4] text-[#8B2E2E] font-semibold',
  [SupplierStatementStatus.CLOSED]:
    'border-[#1C1410]/30 bg-[#1C1410] text-[#EBCF8F]',
};
