'use client';

import {
  CANONICAL_PO_STATUSES,
  CanonicalPoStatus,
  InboundMode,
  MediaAssetType,
  PurchaseOrderStatus,
  RtvStatus,
  SupplierInvoiceMatchStatus,
  SupplierKycStatus,
  SupplierPayableStatus,
  SupplierSlaTier,
  SupplierStatementStatus,
  SupplierTaxType,
  isPoStatusEligibleForGrn,
  normalizeCanonicalPoStatus,
  type CatalogSkuDirectoryItemDto,
  type MediaAssetDto,
  type PurchaseOrderDTO,
  type StockLevelAdminDto,
  type SupplierDTO,
  type SupplierPayableDTO,
  type SupplierPriceTierDto,
  type SupplierSkuCatalogItemDTO,
} from '@atelier/contracts';
import {
  adminFetch,
  extractList,
  normalizeAdminMediaUrl,
} from '@/lib/api-client';
import { formatDateTimeVi, formatVnd } from '@/lib/admin-format';
import { resolveMinioUploadedProofAsset } from './procurement-wave2-utils';

export {
  CANONICAL_PO_STATUSES,
  CanonicalPoStatus,
  isPoStatusEligibleForGrn,
  normalizeCanonicalPoStatus,
};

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
    cls: 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8]',
  },
  [SupplierTaxType.HOUSEHOLD_WORKSHOP]: {
    label: 'Xưởng gia công / Hộ KD (Bảng kê Zalo)',
    shortLabel: 'Xưởng / Hộ KD',
    cls: 'border-[#B45309]/35 bg-[#FFFBEB] text-[#B45309]',
  },
};

export const INBOUND_MODE_BADGES: Record<
  InboundMode,
  { label: string; cls: string }
> = {
  [InboundMode.PLANNED_PO]: {
    label: 'Đặt xưởng (Planned PO)',
    cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
  },
  [InboundMode.DIRECT_GRN]: {
    label: 'Lấy sỉ nhập thẳng (Quick GRN)',
    cls: 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]',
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

export const FORMAT_VND = (amount: number): string => formatVnd(amount);

export function formatDateTime(iso: string | null | undefined): string {
  return formatDateTimeVi(iso);
}

export const PO_STATUS_BADGES: Record<string, { label: string; cls: string }> =
  {
    [PurchaseOrderStatus.NHAP_AI]: {
      label: 'Đề xuất tự động chờ duyệt',
      cls: 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]',
    },
    [PurchaseOrderStatus.PO_DRAFT]: {
      label: 'Bản nháp đặt xưởng',
      cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
    },
    [PurchaseOrderStatus.PO_SENT_ZALO]: {
      label: 'Đã gửi Zalo xưởng',
      cls: 'border-[#B45309]/35 bg-[#FFFBEB] text-[#B45309]',
    },
    [PurchaseOrderStatus.CHO_NCC_XAC_NHAN]: {
      label: 'Chờ xưởng chốt qua Zalo',
      cls: 'border-[#B45309]/35 bg-[#FFFBEB] text-[#B45309]',
    },
    [PurchaseOrderStatus.PO_CONFIRMED]: {
      label: 'Xưởng đã nhận & chốt đơn',
      cls: 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8] font-semibold',
    },
    [PurchaseOrderStatus.PARTIAL_GRN]: {
      label: 'Đã nhập kho một phần',
      cls: 'border-[#B45309]/40 bg-[#FFFBEB] text-[#B45309]',
    },
    [PurchaseOrderStatus.COMPLETED]: {
      label: 'Hoàn tất nhập kho',
      cls: 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D] font-semibold',
    },
    [PurchaseOrderStatus.NEGOTIATING]: {
      label: 'Đang trao đổi giá / lịch giao',
      cls: 'border-[#B45309]/40 bg-[#FFFBEB] text-[#B45309] font-semibold',
    },
    [PurchaseOrderStatus.NCC_DA_XAC_NHAN]: {
      label: 'Xưởng đã xác nhận',
      cls: 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8]',
    },
    [PurchaseOrderStatus.PARTIALLY_SHIPPED]: {
      label: 'Đang giao từng đợt',
      cls: 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8]',
    },
    [PurchaseOrderStatus.IN_TRANSIT]: {
      label: 'Hàng đang trên đường về kho',
      cls: 'border-[#1D4ED8]/40 bg-[#EFF6FF] text-[#1D4ED8] font-semibold',
    },
    [PurchaseOrderStatus.HOAN_TAT_MOT_PHAN]: {
      label: 'Đã nhập kho một phần',
      cls: 'border-[#B45309]/40 bg-[#FFFBEB] text-[#B45309]',
    },
    [PurchaseOrderStatus.HOAN_TAT]: {
      label: 'Hoàn tất nhập kho',
      cls: 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]',
    },
    [PurchaseOrderStatus.MATCHING_3WAY]: {
      label: 'Đang đối chiếu chứng từ',
      cls: 'border-indigo-500/35 bg-indigo-50 text-indigo-800',
    },
    [PurchaseOrderStatus.AP_APPROVED]: {
      label: 'Đã duyệt thanh toán',
      cls: 'border-[#15803D]/45 bg-[#ECFDF5] text-[#15803D] font-semibold',
    },
    [PurchaseOrderStatus.VARIANCE_HOLD]: {
      label: 'Cần kiểm tra chênh lệch',
      cls: 'border-[#C81E1E]/40 bg-[#FEF2F2] text-[#C81E1E] font-semibold',
    },
    [PurchaseOrderStatus.DA_HUY]: {
      label: 'Đã hủy',
      cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
    },
    [PurchaseOrderStatus.CANCELLED]: {
      label: 'Đã hủy',
      cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
    },
    [PurchaseOrderStatus.SUPPLIER_REJECTED]: {
      label: 'Xưởng báo hoãn / từ chối',
      cls: 'border-[#C81E1E]/40 bg-[#FEF2F2] text-[#C81E1E] font-semibold',
    },
  };

export const SLA_TIER_STYLE: Record<
  SupplierSlaTier,
  { label: string; cls: string }
> = {
  [SupplierSlaTier.A]: {
    label: 'Hạng A · Rất uy tín',
    cls: 'border-[#15803D]/40 bg-[#ECFDF5] text-[#15803D]',
  },
  [SupplierSlaTier.B]: {
    label: 'Hạng B · Ổn định',
    cls: 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8]',
  },
  [SupplierSlaTier.C]: {
    label: 'Hạng C · Cần lưu ý tiến độ',
    cls: 'border-[#B45309]/40 bg-[#FFFBEB] text-[#B45309]',
  },
  [SupplierSlaTier.D]: {
    label: 'Hạng D · Hay trễ / lỗi cao',
    cls: 'border-[#C81E1E]/40 bg-[#FEF2F2] text-[#C81E1E]',
  },
};

export const KYC_STATUS_LABELS_VI: Record<string, string> = {
  [SupplierKycStatus.PENDING]: 'Chờ bổ sung thông tin',
  [SupplierKycStatus.SUBMITTED]: 'Đang duyệt hồ sơ',
  [SupplierKycStatus.VERIFIED]: 'Đã xác minh đầy đủ',
  [SupplierKycStatus.REJECTED]: 'Cần cập nhật lại hồ sơ',
  [SupplierKycStatus.SUSPENDED]: 'Tạm ngưng hợp tác',
};

export const PAYMENT_TERM_LABELS_VI: Record<string, string> = {
  COD: 'Thanh toán khi nhận hàng',
  IMMEDIATE: 'Thanh toán ngay khi nhận hàng',
  PREPAID: 'Thanh toán trước 100%',
  '30_70': 'Cọc 30% · Tất toán 70%',
  DEPOSIT_30_70: 'Cọc 30% · Tất toán 70%',
  '50_50': 'Cọc 50% · Tất toán 50%',
  DEPOSIT_50_50: 'Cọc 50% · Tất toán 50%',
  NET_7: 'Công nợ 7 ngày',
  NET7: 'Công nợ 7 ngày',
  NET_15: 'Công nợ 15 ngày',
  NET15: 'Công nợ 15 ngày',
  NET_30: 'Công nợ 30 ngày',
  NET30: 'Công nợ 30 ngày',
  NET_45: 'Công nợ 45 ngày',
  NET45: 'Công nợ 45 ngày',
  NET_60: 'Công nợ 60 ngày',
  NET60: 'Công nợ 60 ngày',
};

export function formatPaymentTermVi(
  code: string | null | undefined,
  fallbackDays?: number | null,
): string {
  const norm = (code || '').trim().toUpperCase();
  if (norm && PAYMENT_TERM_LABELS_VI[norm]) {
    return PAYMENT_TERM_LABELS_VI[norm]!;
  }
  const netMatch = norm.match(/^NET_?(\d+)$/);
  if (netMatch) {
    return `Công nợ ${netMatch[1]} ngày`;
  }
  if (typeof fallbackDays === 'number' && fallbackDays > 0) {
    return `Công nợ ${fallbackDays} ngày`;
  }
  return 'Theo thỏa thuận hợp đồng';
}

export const KYC_STATUS_STYLE: Record<SupplierKycStatus, string> = {
  [SupplierKycStatus.PENDING]:
    'border-[#B45309]/35 bg-[#FFFBEB] text-[#B45309]',
  [SupplierKycStatus.SUBMITTED]:
    'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8]',
  [SupplierKycStatus.VERIFIED]:
    'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]',
  [SupplierKycStatus.REJECTED]:
    'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]',
  [SupplierKycStatus.SUSPENDED]:
    'border-[#C81E1E] bg-[#C81E1E] text-white',
};

export const MATCH_STATUS_STYLE: Record<SupplierInvoiceMatchStatus, string> = {
  [SupplierInvoiceMatchStatus.PENDING_MATCH]:
    'border-[#B45309]/35 bg-[#FFFBEB] text-[#B45309]',
  [SupplierInvoiceMatchStatus.MATCHED]:
    'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]',
  [SupplierInvoiceMatchStatus.AP_APPROVED]:
    'border-[#15803D] bg-[#15803D] text-white',
  [SupplierInvoiceMatchStatus.VARIANCE_HOLD]:
    'border-[#C81E1E]/40 bg-[#FEF2F2] text-[#C81E1E] font-semibold',
  [SupplierInvoiceMatchStatus.REJECTED]:
    'border-[#C81E1E] bg-[#C81E1E] text-white',
};

export const RTV_STATUS_STYLE: Record<RtvStatus, string> = {
  [RtvStatus.DRAFT]:
    'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
  [RtvStatus.APPROVED]: 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8]',
  [RtvStatus.SHIPPED]: 'border-[#B45309]/40 bg-[#FFFBEB] text-[#B45309]',
  [RtvStatus.SHIPPED_TO_VENDOR]:
    'border-[#B45309]/40 bg-[#FFFBEB] text-[#B45309]',
  [RtvStatus.SUPPLIER_ACKNOWLEDGED]:
    'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]',
  [RtvStatus.CREDITED]:
    'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]',
  [RtvStatus.SETTLED]:
    'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]',
  [RtvStatus.CANCELLED]: 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]',
};

export const PAYABLE_STATUS_STYLE: Record<string, string> = {
  [SupplierPayableStatus.UNPAID]:
    'border-[#B45309]/35 bg-[#FFFBEB] text-[#B45309]',
  [SupplierPayableStatus.PENDING_RECONCILE]:
    'border-[#B45309]/35 bg-[#FFFBEB] text-[#B45309]',
  [SupplierPayableStatus.PENDING_MATCH]:
    'border-[#B45309]/35 bg-[#FFFBEB] text-[#B45309]',
  [SupplierPayableStatus.AP_APPROVED]:
    'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8]',
  [SupplierPayableStatus.APPROVED]:
    'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8]',
  [SupplierPayableStatus.VARIANCE_HOLD]:
    'border-[#C81E1E]/40 bg-[#FEF2F2] text-[#C81E1E] font-semibold',
  [SupplierPayableStatus.PARTIALLY_PAID]:
    'border-[#1D4ED8]/40 bg-[#EFF6FF] text-[#1D4ED8] font-semibold',
  [SupplierPayableStatus.OVERDUE]:
    'border-[#C81E1E] bg-[#C81E1E] text-white font-semibold',
  [SupplierPayableStatus.DISPUTED]:
    'border-[#C81E1E]/40 bg-[#FEF2F2] text-[#C81E1E]',
  [SupplierPayableStatus.PAID]:
    'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D] font-semibold',
};

export const STATEMENT_STATUS_STYLE: Record<SupplierStatementStatus, string> = {
  [SupplierStatementStatus.DRAFT]:
    'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
  [SupplierStatementStatus.ISSUED]:
    'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8]',
  [SupplierStatementStatus.SUPPLIER_CONFIRMED]:
    'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D] font-semibold',
  [SupplierStatementStatus.DISPUTED]:
    'border-[#C81E1E]/40 bg-[#FEF2F2] text-[#C81E1E] font-semibold',
  [SupplierStatementStatus.CLOSED]:
    'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]',
};

// ============================================================================
// Phase C — 6 Canonical PO Statuses, 5-Step Pipeline & Direct MinIO Photo Upload
// ============================================================================

export const RTV_STATUS_LABELS_VI: Record<string, string> = {
  [RtvStatus.DRAFT]: 'Mới tạo phiếu trả',
  [RtvStatus.APPROVED]: 'Đã duyệt chờ gửi xưởng',
  [RtvStatus.SHIPPED]: 'Đã gửi trả về xưởng',
  [RtvStatus.SHIPPED_TO_VENDOR]: 'Đã gửi trả về xưởng',
  [RtvStatus.SUPPLIER_ACKNOWLEDGED]: 'Xưởng đã nhận hàng trả',
  [RtvStatus.CREDITED]: 'Đã trừ vào công nợ',
  [RtvStatus.SETTLED]: 'Đã tất toán cấn trừ',
  [RtvStatus.CANCELLED]: 'Đã hủy phiếu trả',
};

export const PAYABLE_STATUS_LABELS_VI: Record<string, string> = {
  [SupplierPayableStatus.UNPAID]: 'Chờ thanh toán',
  [SupplierPayableStatus.PENDING_RECONCILE]: 'Chờ đối chiếu tiền hàng',
  [SupplierPayableStatus.PENDING_MATCH]: 'Chờ kiểm tra chứng từ',
  [SupplierPayableStatus.AP_APPROVED]: 'Sẵn sàng chuyển khoản',
  [SupplierPayableStatus.APPROVED]: 'Sẵn sàng chuyển khoản',
  [SupplierPayableStatus.VARIANCE_HOLD]: 'Cần xem lại chênh lệch',
  [SupplierPayableStatus.PARTIALLY_PAID]: 'Đã trả một phần',
  [SupplierPayableStatus.OVERDUE]: 'Quá hạn thanh toán',
  [SupplierPayableStatus.DISPUTED]: 'Đang rà soát với xưởng',
  [SupplierPayableStatus.PAID]: 'Đã tất toán đủ',
};

export const CANONICAL_PO_STATUS_BADGES: Record<
  CanonicalPoStatus,
  { label: string; shortLabel: string; cls: string }
> = {
  PO_DRAFT: {
    label: '① Bản nháp đặt xưởng',
    shortLabel: 'Bản nháp',
    cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
  },
  PO_SENT: {
    label: '② Đã gửi xưởng / Chờ giao',
    shortLabel: 'Đã gửi xưởng',
    cls: 'border-[#B45309]/35 bg-[#FFFBEB] text-[#B45309] font-semibold',
  },
  PO_CONFIRMED: {
    label: '③ Xưởng đã nhận & chốt cọc',
    shortLabel: 'Đã chốt xưởng',
    cls: 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8] font-semibold',
  },
  PARTIAL_GRN: {
    label: '④ Đã nhập kho một phần',
    shortLabel: 'Nhập một phần',
    cls: 'border-[#B45309]/45 bg-[#FFFBEB] text-[#B45309] font-semibold',
  },
  COMPLETED: {
    label: '⑤ Hoàn tất nhập kho',
    shortLabel: 'Hoàn tất nhập',
    cls: 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D] font-semibold',
  },
  CANCELLED: {
    label: '✕ Đã hủy đơn đặt',
    shortLabel: 'Đã hủy',
    cls: 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]',
  },
};

export function resolvePoCanonicalStatus(
  po: Pick<ExtendedPurchaseOrder, 'status' | 'canonicalStatus'>,
): CanonicalPoStatus {
  return po.canonicalStatus ?? normalizeCanonicalPoStatus(po.status);
}

export const PROCUREMENT_5STEP_META = [
  {
    id: 'STEP_1_DRAFT',
    stepNo: '①',
    label: 'Lập PO',
    shortDesc: 'Chọn mẫu Màu × Size & giá MOQ',
    subTab: 'PO_QUICK_GRN' as const,
    poFilter: 'PO_DRAFT' as CanonicalPoStatus,
  },
  {
    id: 'STEP_2_SENT',
    stepNo: '②',
    label: 'Gửi Xưởng',
    shortDesc: 'Xuất PDF/PNG gửi Zalo xưởng (nhập GRN ngay được)',
    subTab: 'PO_QUICK_GRN' as const,
    poFilter: 'PO_SENT' as CanonicalPoStatus,
  },
  {
    id: 'STEP_3_CONFIRMED',
    stepNo: '③',
    label: 'Xưởng Nhận & Cọc',
    shortDesc: 'Lưu ảnh chốt Zalo, hẹn ngày giao & tiền cọc',
    subTab: 'PO_QUICK_GRN' as const,
    poFilter: 'PO_CONFIRMED' as CanonicalPoStatus,
  },
  {
    id: 'STEP_4_GRN',
    stepNo: '④',
    label: 'Kiểm Nhận GRN',
    shortDesc: 'Nhập kho thực tế, tách SL lỗi QC & tính FIFO/WAC',
    subTab: 'GRN_RTV' as const,
    poFilter: null,
  },
  {
    id: 'STEP_5_AP_VIETQR',
    stepNo: '⑤',
    label: 'Tất Toán VietQR',
    shortDesc: 'Cần trả = Nhập kho − Cọc − Trả lỗi + Ảnh ủy nhiệm chi',
    subTab: 'AP_VIETQR' as const,
    poFilter: null,
  },
] as const;

export async function uploadProcurementPhotoToMinio(
  file: File,
  assetType: MediaAssetType = MediaAssetType.PAYMENT_ADVICE,
): Promise<{ ok: true; url: string; objectKey: string | null } | { ok: false; error: string }> {
  const allowedTypes = ['image/png', 'image/jpeg', 'image/webp'];
  if (!allowedTypes.includes(file.type)) {
    return {
      ok: false,
      error: 'Chỉ hỗ trợ tệp ảnh PNG, JPEG hoặc WebP.',
    };
  }
  try {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('assetType', assetType);
    const res = await adminFetch<
      MediaAssetDto & { url?: string; assetId?: string; objectKey?: string }
    >('/api/v1/admin/media/upload', {
      method: 'POST',
      timeoutMs: 60_000,
      body: fd,
    });
    if (!res.ok || !res.data) {
      return {
        ok: false,
        error: res.error?.message || 'Tải ảnh chứng từ lên kho lưu trữ thất bại.',
      };
    }
    const resolved = resolveMinioUploadedProofAsset(res.data);
    if (!resolved.url) {
      return {
        ok: false,
        error: 'Hệ thống lưu trữ chưa trả về đường dẫn ảnh hợp lệ.',
      };
    }
    return {
      ok: true,
      url: resolved.url,
      objectKey: resolved.objectKey,
    };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : 'Lỗi kết nối khi tải ảnh chứng từ lên máy chủ.',
    };
  }
}

// ============================================================================
// Phase C — Catalog Full SKU Directory Merger, Human Labels & Color × Size Matrix
// ============================================================================

export interface MergedCatalogSkuOption extends StockLevelAdminDto {
  productName?: string;
  productSlug?: string;
  productStatus?: string;
  hasCatalogMeta?: boolean;
  colorName?: string;
  colorHex?: string | null;
  sizeCode?: string;
  thumbnailUrl?: string | null;
  retailPriceVnd?: number;
}

const FRIENDLY_WAREHOUSE_NAMES_VI: Record<string, string> = {
  CENTRAL_WH: 'Kho Trung Tâm Miền Bắc',
  HN_ATELIER: 'Cửa hàng Flagship Hà Nội',
  HCM_SHOWROOM: 'Cửa hàng Thảo Điền TP.HCM',
  ALL: 'Toàn chuỗi',
  ALL_WAREHOUSES: 'Toàn chuỗi',
};

export function formatFriendlyWarehouseName(
  code: string | null | undefined,
  warehouses?: readonly { code: string; name?: string | null }[],
): string {
  const trimmed = code?.trim() || '';
  if (!trimmed) return '—';
  const upper = trimmed.toUpperCase();
  if (upper === 'ALL' || upper === 'ALL_WAREHOUSES') return 'Toàn chuỗi';

  const matched = warehouses?.find((w) => w.code.trim().toUpperCase() === upper);
  const candidateName = matched?.name?.trim() || '';
  if (candidateName && !/^[A-Z0-9_]+$/.test(candidateName)) {
    return candidateName;
  }
  return FRIENDLY_WAREHOUSE_NAMES_VI[upper] ?? (candidateName || trimmed);
}

export function buildPerWarehouseAvailableMap(
  stockLevels: readonly StockLevelAdminDto[],
): Map<string, Map<string, number>> {
  const outer = new Map<string, Map<string, number>>();
  const allBucket = new Map<string, number>();
  outer.set('ALL', allBucket);

  const addQty = (bucket: Map<string, number>, key: string, qty: number) => {
    if (!key) return;
    bucket.set(key, (bucket.get(key) ?? 0) + qty);
  };

  for (const row of stockLevels) {
    const whRaw = row.warehouseCode?.trim() || '';
    if (!whRaw) continue;
    const whUpper = whRaw.toUpperCase();
    let bucket = outer.get(whUpper);
    if (!bucket) {
      bucket = new Map<string, number>();
      outer.set(whUpper, bucket);
      if (whRaw !== whUpper) outer.set(whRaw, bucket);
    }
    const qty = Math.max(0, Number(row.availableQty) || 0);
    addQty(bucket, row.skuId, qty);
    addQty(allBucket, row.skuId, qty);
    if (row.skuCode) {
      const codeTrim = row.skuCode.trim();
      const codeUpper = codeTrim.toUpperCase();
      if (codeTrim !== row.skuId) {
        addQty(bucket, codeTrim, qty);
        addQty(allBucket, codeTrim, qty);
      }
      if (codeUpper !== codeTrim && codeUpper !== row.skuId) {
        addQty(bucket, codeUpper, qty);
        addQty(allBucket, codeUpper, qty);
      }
    }
  }
  return outer;
}

export function getSkuWarehouseAvailableQty(
  map: ReadonlyMap<string, ReadonlyMap<string, number>>,
  warehouseCode: string | null | undefined,
  skuId?: string | null,
  skuCode?: string | null,
): number {
  const whRaw = warehouseCode?.trim() || '';
  const whUpper = whRaw.toUpperCase();
  const bucketKey =
    !whUpper || whUpper === 'ALL' || whUpper === 'ALL_WAREHOUSES'
      ? 'ALL'
      : whUpper;
  const bucket = map.get(bucketKey) ?? map.get(whRaw);
  if (!bucket) return 0;

  const idKey = skuId?.trim() || '';
  if (idKey && bucket.has(idKey)) return bucket.get(idKey) ?? 0;

  const codeKey = skuCode?.trim() || '';
  if (codeKey) {
    if (bucket.has(codeKey)) return bucket.get(codeKey) ?? 0;
    const codeUpper = codeKey.toUpperCase();
    if (bucket.has(codeUpper)) return bucket.get(codeUpper) ?? 0;
  }
  if (idKey) {
    const idUpper = idKey.toUpperCase();
    if (bucket.has(idUpper)) return bucket.get(idUpper) ?? 0;
  }
  return 0;
}

export interface HumanSkuDisplayMeta {
  skuId: string;
  skuCode: string;
  productId: string;
  productName: string;
  colorName: string;
  colorHex?: string | null;
  sizeCode: string;
  thumbnailUrl: string | null;
  retailPriceVnd: number;
  hasCatalogMeta: boolean;
  title: string;
  subtitle: string;
  fullLabel: string;
}

const KNOWN_SIZE_TOKENS = new Set([
  'XXS',
  'XS',
  'S',
  'M',
  'L',
  'XL',
  'XXL',
  '2XL',
  '3XL',
  'FREE',
  'ONESIZE',
]);

function inferColorAndSizeFromSkuCode(skuCode: string): {
  inferredProduct: string;
  inferredColor: string;
  inferredSize: string;
} {
  const parts = skuCode
    .trim()
    .split(/[-_]+/)
    .filter(Boolean);
  if (parts.length >= 3) {
    const last = parts[parts.length - 1]!.toUpperCase();
    if (KNOWN_SIZE_TOKENS.has(last) || /^\d{2}$/.test(last)) {
      const color = parts[parts.length - 2]!;
      const prod = parts.slice(0, -2).join('-');
      return {
        inferredProduct: prod || skuCode,
        inferredColor: color,
        inferredSize: last,
      };
    }
  }
  return {
    inferredProduct: skuCode,
    inferredColor: 'Mặc định',
    inferredSize: 'FREE',
  };
}

export async function fetchAdminCatalogSkuDirectory(): Promise<
  CatalogSkuDirectoryItemDto[]
> {
  const dirRes = await adminFetch<unknown>(
    '/api/v1/admin/catalog/sku-directory',
  );
  if (dirRes.ok && dirRes.data) {
    const items = extractList<CatalogSkuDirectoryItemDto>(dirRes.data, [
      'items',
      'skus',
      'directory',
      'list',
    ]);
    if (items.length > 0) return items;
  }

  // Fallback to admin products list if sku-directory is empty/unavailable
  const prodRes = await adminFetch<unknown>(
    '/api/v1/admin/products?page=1&limit=100',
  );
  if (!prodRes.ok || !prodRes.data) return [];
  const rawProducts = extractList<Record<string, unknown>>(prodRes.data, [
    'items',
    'products',
    'list',
  ]);
  const flattened: CatalogSkuDirectoryItemDto[] = [];
  for (const prod of rawProducts) {
    const productId = typeof prod.id === 'string' ? prod.id : '';
    const productName =
      typeof prod.name === 'string'
        ? prod.name
        : typeof prod.title === 'string'
          ? prod.title
          : '';
    if (!productId || !productName) continue;
    const productStatus =
      typeof prod.status === 'string'
        ? prod.status.trim().toUpperCase()
        : undefined;
    if (productStatus === 'ARCHIVED') continue;
    const productSlug =
      typeof prod.slug === 'string' ? prod.slug : undefined;
    const basePrice =
      typeof prod.basePriceVnd === 'number'
        ? prod.basePriceVnd
        : typeof prod.priceVnd === 'number'
          ? prod.priceVnd
          : 0;
    const variants = Array.isArray(prod.variants)
      ? (prod.variants as Record<string, unknown>[])
      : [];
    for (const variant of variants) {
      const colorName =
        typeof variant.colorName === 'string'
          ? variant.colorName
          : typeof variant.color === 'string'
            ? variant.color
            : 'Mặc định';
      const colorHex =
        typeof variant.colorHex === 'string' ? variant.colorHex : null;
      const thumb =
        typeof variant.thumbnailUrl === 'string'
          ? variant.thumbnailUrl
          : typeof prod.thumbnailUrl === 'string'
            ? prod.thumbnailUrl
            : null;
      const skus = Array.isArray(variant.skus)
        ? (variant.skus as Record<string, unknown>[])
        : [];
      for (const s of skus) {
        const skuId = typeof s.id === 'string' ? s.id : typeof s.skuId === 'string' ? s.skuId : '';
        const skuCode =
          typeof s.skuCode === 'string'
            ? s.skuCode
            : typeof s.code === 'string'
              ? s.code
              : '';
        if (!skuId || !skuCode) continue;
        flattened.push({
          skuId,
          skuCode,
          productId,
          productSlug,
          productName,
          variantId: typeof variant.id === 'string' ? variant.id : undefined,
          colorName,
          colorHex,
          sizeCode:
            typeof s.sizeCode === 'string'
              ? s.sizeCode
              : typeof s.size === 'string'
                ? s.size
                : 'FREE',
          thumbnailUrl: thumb,
          retailPriceVnd:
            typeof s.priceVnd === 'number'
              ? s.priceVnd
              : typeof s.retailPriceVnd === 'number'
                ? s.retailPriceVnd
                : basePrice,
          ...(productStatus ? { status: productStatus } : {}),
          inStock: Boolean(s.inStock),
        });
      }
    }
  }
  return flattened;
}

export function mergeCatalogSkusWithStockLevels(
  catalogSkus: readonly CatalogSkuDirectoryItemDto[],
  stockLevels: readonly StockLevelAdminDto[],
  defaultWarehouseCode = 'CENTRAL_WH',
): MergedCatalogSkuOption[] {
  const stockAggBySkuId = new Map<
    string,
    {
      sample: StockLevelAdminDto;
      availableQty: number;
      reservedQty: number;
      committedQty: number;
    }
  >();
  const stockAggByCode = new Map<string, string>();

  for (const row of stockLevels) {
    const existing = stockAggBySkuId.get(row.skuId);
    if (!existing) {
      stockAggBySkuId.set(row.skuId, {
        sample: row,
        availableQty: row.availableQty,
        reservedQty: row.reservedQty,
        committedQty: row.committedQty,
      });
    } else {
      existing.availableQty += row.availableQty;
      existing.reservedQty += row.reservedQty;
      existing.committedQty += row.committedQty;
    }
    if (row.skuCode) {
      stockAggByCode.set(row.skuCode.toUpperCase(), row.skuId);
    }
  }

  const merged = new Map<string, MergedCatalogSkuOption>();

  for (const cat of catalogSkus) {
    const catStatus = cat.status?.trim().toUpperCase();
    if (catStatus === 'ARCHIVED') continue;
    const matchedSkuId =
      (stockAggBySkuId.has(cat.skuId) && cat.skuId) ||
      stockAggByCode.get(cat.skuCode.toUpperCase()) ||
      cat.skuId;
    const agg = stockAggBySkuId.get(matchedSkuId);
    merged.set(cat.skuId, {
      id: agg?.sample.id ?? `cat-${cat.skuId}`,
      skuId: cat.skuId,
      skuCode: cat.skuCode,
      productId: cat.productId,
      warehouseId: agg?.sample.warehouseId ?? defaultWarehouseCode,
      warehouseCode: agg?.sample.warehouseCode ?? defaultWarehouseCode,
      warehouseName: agg?.sample.warehouseName ?? defaultWarehouseCode,
      availableQty: agg?.availableQty ?? 0,
      reservedQty: agg?.reservedQty ?? 0,
      committedQty: agg?.committedQty ?? 0,
      safetyThreshold: agg?.sample.safetyThreshold ?? 3,
      lowStockWarning: (agg?.availableQty ?? 0) <= (agg?.sample.safetyThreshold ?? 3),
      updatedAt: agg?.sample.updatedAt ?? new Date(0).toISOString(),
      productName: cat.productName,
      productSlug: cat.productSlug,
      productStatus: catStatus || 'PUBLISHED',
      hasCatalogMeta: true,
      colorName: cat.colorName,
      colorHex: cat.colorHex ?? null,
      sizeCode: cat.sizeCode,
      thumbnailUrl: cat.thumbnailUrl ?? null,
      retailPriceVnd: cat.retailPriceVnd,
    });
  }

  // Only fold unmapped stock_levels into fallback options when catalogSkus failed to load;
  // when catalogSkus is populated, omitted stock_levels belong to ARCHIVED products.
  if (catalogSkus.length === 0) {
    for (const [skuId, agg] of stockAggBySkuId.entries()) {
      const codeUpper = (agg.sample.skuCode || '').toUpperCase();
      const alreadyCovered =
        merged.has(skuId) ||
        Array.from(merged.values()).some(
          (m) =>
            (m.skuCode || '').toUpperCase() === codeUpper &&
            codeUpper.length > 0,
        );
      if (!alreadyCovered) {
        merged.set(skuId, {
          ...agg.sample,
          hasCatalogMeta: false,
          availableQty: agg.availableQty,
          reservedQty: agg.reservedQty,
          committedQty: agg.committedQty,
        });
      }
    }
  }

  return Array.from(merged.values());
}

export function buildCatalogSkuLookupMap(
  catalogSkus: readonly CatalogSkuDirectoryItemDto[],
  stockLevels: readonly StockLevelAdminDto[] = [],
): Map<string, HumanSkuDisplayMeta> {
  const map = new Map<string, HumanSkuDisplayMeta>();

  for (const cat of catalogSkus) {
    const title = `${cat.productName} · ${cat.colorName} · Size ${cat.sizeCode}`;
    const safeThumb = cat.thumbnailUrl
      ? normalizeAdminMediaUrl(cat.thumbnailUrl) || null
      : null;
    const meta: HumanSkuDisplayMeta = {
      skuId: cat.skuId,
      skuCode: cat.skuCode,
      productId: cat.productId,
      productName: cat.productName,
      colorName: cat.colorName,
      colorHex: cat.colorHex ?? null,
      sizeCode: cat.sizeCode,
      thumbnailUrl: safeThumb,
      retailPriceVnd: cat.retailPriceVnd ?? 0,
      hasCatalogMeta: true,
      title,
      subtitle: cat.skuCode,
      fullLabel: `${title} (${cat.skuCode})`,
    };
    map.set(cat.skuId, meta);
    map.set(cat.skuCode, meta);
    map.set(cat.skuCode.toUpperCase(), meta);
  }

  for (const st of stockLevels) {
    const code = st.skuCode || st.skuId;
    if (!map.has(st.skuId) && !map.has(code) && !map.has(code.toUpperCase())) {
      const inferred = inferColorAndSizeFromSkuCode(code);
      const meta: HumanSkuDisplayMeta = {
        skuId: st.skuId,
        skuCode: code,
        productId: st.productId,
        productName: inferred.inferredProduct,
        colorName: inferred.inferredColor,
        colorHex: null,
        sizeCode: inferred.inferredSize,
        thumbnailUrl: null,
        retailPriceVnd: 0,
        hasCatalogMeta: false,
        title: code,
        subtitle: `${inferred.inferredColor} · Size ${inferred.inferredSize}`,
        fullLabel: code,
      };
      map.set(st.skuId, meta);
      map.set(code, meta);
      map.set(code.toUpperCase(), meta);
    } else {
      const existing =
        map.get(st.skuId) ?? map.get(code) ?? map.get(code.toUpperCase());
      if (existing) {
        map.set(st.skuId, existing);
        if (st.skuCode) {
          map.set(st.skuCode, existing);
          map.set(st.skuCode.toUpperCase(), existing);
        }
      }
    }
  }

  return map;
}

export function formatHumanSkuDisplay(
  skuIdOrCode: string | null | undefined,
  lookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta> | null,
  fallbackCode?: string | null,
): {
  title: string;
  subtitle: string;
  fullLabel: string;
  hasCatalogMeta: boolean;
  skuCode: string;
  productId: string;
  productName: string;
  colorName: string;
  colorHex: string | null;
  sizeCode: string;
  thumbnailUrl: string | null;
  retailPriceVnd: number;
} {
  const key1 = skuIdOrCode?.trim() || '';
  const key2 = fallbackCode?.trim() || '';
  const found = lookupMap
    ? (key1 && (lookupMap.get(key1) ?? lookupMap.get(key1.toUpperCase()))) ||
      (key2 && (lookupMap.get(key2) ?? lookupMap.get(key2.toUpperCase()))) ||
      null
    : null;

  if (found && found.hasCatalogMeta) {
    const safeThumb = found.thumbnailUrl
      ? normalizeAdminMediaUrl(found.thumbnailUrl) || null
      : null;
    return {
      title: found.title,
      subtitle: found.subtitle,
      fullLabel: found.fullLabel,
      hasCatalogMeta: true,
      skuCode: found.skuCode,
      productId: found.productId,
      productName: found.productName,
      colorName: found.colorName,
      colorHex: found.colorHex ?? null,
      sizeCode: found.sizeCode,
      thumbnailUrl: safeThumb,
      retailPriceVnd: found.retailPriceVnd ?? 0,
    };
  }
  const cleanCode = key2 || found?.skuCode || key1 || '—';
  const inferred =
    cleanCode && cleanCode !== '—'
      ? inferColorAndSizeFromSkuCode(cleanCode)
      : null;
  return {
    title: cleanCode,
    subtitle:
      found?.subtitle ||
      (inferred ? `${inferred.inferredColor} · Size ${inferred.inferredSize}` : ''),
    fullLabel: cleanCode,
    hasCatalogMeta: false,
    skuCode: cleanCode,
    productId: found?.productId || '',
    productName: found?.productName || inferred?.inferredProduct || cleanCode,
    colorName: found?.colorName || inferred?.inferredColor || '',
    colorHex: found?.colorHex ?? null,
    sizeCode: found?.sizeCode || inferred?.inferredSize || '',
    thumbnailUrl: found?.thumbnailUrl
      ? normalizeAdminMediaUrl(found.thumbnailUrl) || null
      : null,
    retailPriceVnd: found?.retailPriceVnd ?? 0,
  };
}

export const CANONICAL_APPAREL_SIZE_ORDER = [
  'XXS',
  'XS',
  'S',
  'M',
  'L',
  'XL',
  'XXL',
  '2XL',
  '3XL',
  'FREE',
  'ONESIZE',
] as const;

export function compareApparelSizeCode(a: string, b: string): number {
  const ua = a.trim().toUpperCase();
  const ub = b.trim().toUpperCase();
  const ia = CANONICAL_APPAREL_SIZE_ORDER.indexOf(
    ua as (typeof CANONICAL_APPAREL_SIZE_ORDER)[number],
  );
  const ib = CANONICAL_APPAREL_SIZE_ORDER.indexOf(
    ub as (typeof CANONICAL_APPAREL_SIZE_ORDER)[number],
  );
  if (ia !== -1 && ib !== -1) return ia - ib;
  if (ia !== -1) return -1;
  if (ib !== -1) return 1;
  return ua.localeCompare(ub, 'vi', { numeric: true });
}

export interface ProductMatrixOption {
  productId: string;
  productName: string;
  skuCount: number;
}

export interface ApparelColorSizeMatrixView {
  products: ProductMatrixOption[];
  selectedProductId: string;
  selectedProductName: string;
  colors: string[];
  sizes: string[];
  cells: Map<string, MergedCatalogSkuOption>;
}

export function buildProductColorSizeMatrix(
  skus: readonly MergedCatalogSkuOption[],
  requestedProductId?: string,
): ApparelColorSizeMatrixView {
  const productGroups = new Map<
    string,
    { productName: string; rows: MergedCatalogSkuOption[] }
  >();

  for (const sku of skus) {
    const code = sku.skuCode || sku.skuId;
    const inferred = inferColorAndSizeFromSkuCode(code);
    const pid = sku.productId || inferred.inferredProduct;
    const pname = sku.productName?.trim() || inferred.inferredProduct;
    const group = productGroups.get(pid);
    if (!group) {
      productGroups.set(pid, { productName: pname, rows: [sku] });
    } else {
      if (!group.productName && pname) group.productName = pname;
      group.rows.push(sku);
    }
  }

  const products: ProductMatrixOption[] = Array.from(productGroups.entries()).map(
    ([productId, g]) => ({
      productId,
      productName: g.productName,
      skuCount: g.rows.length,
    }),
  );

  const selectedProductId =
    requestedProductId && productGroups.has(requestedProductId)
      ? requestedProductId
      : (products[0]?.productId ?? '');
  const activeGroup = productGroups.get(selectedProductId);
  const colorSet = new Set<string>();
  const sizeSet = new Set<string>();
  const cells = new Map<string, MergedCatalogSkuOption>();

  for (const sku of activeGroup?.rows ?? []) {
    const inferred = inferColorAndSizeFromSkuCode(sku.skuCode || sku.skuId);
    const color = sku.colorName?.trim() || inferred.inferredColor;
    const size = (sku.sizeCode?.trim() || inferred.inferredSize).toUpperCase();
    colorSet.add(color);
    sizeSet.add(size);
    const cellKey = `${color}:::${size}`;
    if (!cells.has(cellKey)) {
      cells.set(cellKey, sku);
    }
  }

  return {
    products,
    selectedProductId,
    selectedProductName: activeGroup?.productName ?? '',
    colors: Array.from(colorSet),
    sizes: Array.from(sizeSet).sort(compareApparelSizeCode),
    cells,
  };
}

// ============================================================================
// Wave 1 — Supplier Catalog Strict Product Filtering, MOQ Tier Costing & CSV Proposals
// ============================================================================

export interface SupplierVisualProductCardItem {
  productId: string;
  productName: string;
  productStatus: string;
  primarySkuId: string;
  primarySkuCode: string;
  thumbnailUrl: string | null;
  skuCount: number;
  colorCount: number;
  sizeCount: number;
  moq: number;
  leadTimeDays: number;
  baseUnitCostVnd: number;
  priceTiers: SupplierPriceTierDto[];
  skus: MergedCatalogSkuOption[];
}

export interface FilteredSupplierCatalogResult {
  supplierSkus: MergedCatalogSkuOption[];
  supplierProducts: SupplierVisualProductCardItem[];
  unassignedProducts: Array<{
    productId: string;
    productName: string;
    productStatus: string;
    primarySkuId: string;
    primarySkuCode: string;
    thumbnailUrl: string | null;
    retailPriceVnd: number;
    skus: MergedCatalogSkuOption[];
  }>;
  catalogEntryBySkuKey: Map<string, SupplierSkuCatalogItemDTO>;
}

export function resolveSupplierTierUnitCostVnd(
  entry:
    | Pick<SupplierSkuCatalogItemDTO, 'baseUnitCostVnd' | 'priceTiers'>
    | null
    | undefined,
  qty: number,
): { unitCostVnd: number; matchedTierMinQty: number | null } {
  if (!entry) return { unitCostVnd: 0, matchedTierMinQty: null };
  const safeQty = Math.max(1, Math.floor(Number(qty) || 1));
  const tiers = Array.isArray(entry.priceTiers) ? entry.priceTiers : [];
  let bestTier: SupplierPriceTierDto | null = null;
  for (const tier of tiers) {
    if (
      tier.minQty <= safeQty &&
      (tier.maxQty === null ||
        tier.maxQty === undefined ||
        safeQty <= tier.maxQty)
    ) {
      if (!bestTier || tier.minQty >= bestTier.minQty) {
        bestTier = tier;
      }
    }
  }
  if (bestTier && typeof bestTier.unitCostVnd === 'number' && bestTier.unitCostVnd > 0) {
    return {
      unitCostVnd: bestTier.unitCostVnd,
      matchedTierMinQty: bestTier.minQty,
    };
  }
  const base =
    typeof entry.baseUnitCostVnd === 'number' && entry.baseUnitCostVnd > 0
      ? entry.baseUnitCostVnd
      : 0;
  return { unitCostVnd: base, matchedTierMinQty: null };
}

export interface DraftLineBelowMoqWarning {
  productId: string;
  productName: string;
  totalQty: number;
  moq: number;
}

export interface ProductTierPricingRecalculationResult<T> {
  lines: T[];
  totalQtyByProductId: Map<string, number>;
  distinctModelCount: number;
  totalUnits: number;
  merchandiseSubtotalVnd: number;
  baseMerchandiseSubtotalVnd: number;
  tierSavedVnd: number;
  belowMoqWarnings: DraftLineBelowMoqWarning[];
}

export function recalculateDraftLinesWithProductTierPricing<
  T extends {
    skuId: string;
    skuCode?: string;
    unitCostVnd: number;
    isManualCost?: boolean;
    quoteHint?: string;
    matchedTierMinQty?: number | null;
  },
>(params: {
  lines: readonly T[];
  getLineQty: (line: T) => number;
  uniqueSkus?: readonly MergedCatalogSkuOption[];
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta> | null;
  catalogEntryBySkuKey: ReadonlyMap<string, SupplierSkuCatalogItemDTO>;
}): ProductTierPricingRecalculationResult<T> {
  const skuByKey = new Map<string, MergedCatalogSkuOption>();
  for (const sku of params.uniqueSkus ?? []) {
    if (sku.skuId) {
      skuByKey.set(sku.skuId, sku);
      skuByKey.set(sku.skuId.toUpperCase(), sku);
    }
    if (sku.skuCode) {
      skuByKey.set(sku.skuCode, sku);
      skuByKey.set(sku.skuCode.toUpperCase(), sku);
    }
  }

  const resolveLineMeta = (line: T) => {
    const idTrim = (line.skuId || '').trim();
    const codeRaw = (line.skuCode || '').trim();
    const opt =
      (idTrim
        ? (skuByKey.get(idTrim) ?? skuByKey.get(idTrim.toUpperCase()))
        : undefined) ??
      (codeRaw
        ? (skuByKey.get(codeRaw) ?? skuByKey.get(codeRaw.toUpperCase()))
        : undefined);
    const lookup = params.skuLookupMap;
    const human =
      (idTrim
        ? (lookup?.get(idTrim) ?? lookup?.get(idTrim.toUpperCase()))
        : undefined) ??
      (codeRaw
        ? (lookup?.get(codeRaw) ?? lookup?.get(codeRaw.toUpperCase()))
        : undefined);
    const skuCode = (
      codeRaw ||
      opt?.skuCode ||
      human?.skuCode ||
      idTrim
    ).trim();
    const productId = (
      opt?.productId ||
      human?.productId ||
      idTrim ||
      skuCode
    ).trim();
    const productName = (
      opt?.productName ||
      human?.productName ||
      skuCode ||
      idTrim ||
      'Mẫu sản phẩm'
    ).trim();
    const entry =
      (idTrim
        ? (params.catalogEntryBySkuKey.get(idTrim) ??
          params.catalogEntryBySkuKey.get(idTrim.toUpperCase()))
        : undefined) ??
      (skuCode
        ? (params.catalogEntryBySkuKey.get(skuCode) ??
          params.catalogEntryBySkuKey.get(skuCode.toUpperCase()))
        : undefined);
    return { productId, productName, skuCode, entry };
  };

  const totalQtyByProductId = new Map<string, number>();
  const productNameById = new Map<string, string>();
  const moqByProductId = new Map<string, number>();
  const distinctModels = new Set<string>();
  const resolvedMetas = params.lines.map((line) => resolveLineMeta(line));

  params.lines.forEach((line, idx) => {
    const meta = resolvedMetas[idx]!;
    const qty = Math.max(0, Math.floor(Number(params.getLineQty(line)) || 0));
    if (!meta.productId) return;
    distinctModels.add(meta.productId);
    totalQtyByProductId.set(
      meta.productId,
      (totalQtyByProductId.get(meta.productId) ?? 0) + qty,
    );
    if (!productNameById.has(meta.productId)) {
      productNameById.set(meta.productId, meta.productName);
    }
    const entryMoq = meta.entry?.moq ?? 0;
    if (entryMoq > 0) {
      const prevMoq = moqByProductId.get(meta.productId) ?? 0;
      if (prevMoq === 0 || entryMoq < prevMoq) {
        moqByProductId.set(meta.productId, entryMoq);
      }
    }
  });

  let totalUnits = 0;
  let merchandiseSubtotalVnd = 0;
  let baseMerchandiseSubtotalVnd = 0;
  let tierSavedVnd = 0;

  const updatedLines = params.lines.map((line, idx) => {
    const meta = resolvedMetas[idx]!;
    const qty = Math.max(0, Math.floor(Number(params.getLineQty(line)) || 0));
    const totalModelQty = totalQtyByProductId.get(meta.productId) ?? qty;
    totalUnits += qty;

    if (line.isManualCost) {
      const manualCost = Math.max(0, Math.round(Number(line.unitCostVnd) || 0));
      merchandiseSubtotalVnd += manualCost * qty;
      baseMerchandiseSubtotalVnd += manualCost * qty;
      return {
        ...line,
        unitCostVnd: manualCost,
        isManualCost: true,
        matchedTierMinQty: null,
        quoteHint: 'Giá thỏa thuận',
      };
    }

    if (meta.entry) {
      const tier = resolveSupplierTierUnitCostVnd(
        meta.entry,
        Math.max(1, totalModelQty),
      );
      const resolvedCost =
        tier.unitCostVnd > 0
          ? tier.unitCostVnd
          : Math.max(0, Math.round(Number(line.unitCostVnd) || 0));
      const baseCost =
        typeof meta.entry.baseUnitCostVnd === 'number' &&
        meta.entry.baseUnitCostVnd > 0
          ? meta.entry.baseUnitCostVnd
          : resolvedCost;
      const savedPerUnit = Math.max(0, baseCost - resolvedCost);
      tierSavedVnd += savedPerUnit * qty;
      merchandiseSubtotalVnd += resolvedCost * qty;
      baseMerchandiseSubtotalVnd += baseCost * qty;
      const quoteHint = tier.matchedTierMinQty
        ? `Giá sỉ ≥${tier.matchedTierMinQty}c`
        : resolvedCost > 0
          ? 'Giá sỉ cơ bản'
          : undefined;
      return {
        ...line,
        unitCostVnd: resolvedCost,
        isManualCost: false,
        matchedTierMinQty: tier.matchedTierMinQty,
        quoteHint,
      };
    }

    const fallbackCost = Math.max(0, Math.round(Number(line.unitCostVnd) || 0));
    merchandiseSubtotalVnd += fallbackCost * qty;
    baseMerchandiseSubtotalVnd += fallbackCost * qty;
    return {
      ...line,
      unitCostVnd: fallbackCost,
      matchedTierMinQty: line.matchedTierMinQty ?? null,
      quoteHint:
        line.quoteHint ?? (fallbackCost > 0 ? 'Giá sỉ cơ bản' : undefined),
    };
  });

  const belowMoqWarnings: DraftLineBelowMoqWarning[] = [];
  for (const [productId, totalQty] of totalQtyByProductId.entries()) {
    const moq = moqByProductId.get(productId) ?? 0;
    if (moq > 0 && totalQty < moq) {
      belowMoqWarnings.push({
        productId,
        productName: productNameById.get(productId) ?? productId,
        totalQty,
        moq,
      });
    }
  }

  return {
    lines: updatedLines,
    totalQtyByProductId,
    distinctModelCount: distinctModels.size,
    totalUnits,
    merchandiseSubtotalVnd,
    baseMerchandiseSubtotalVnd,
    tierSavedVnd,
    belowMoqWarnings,
  };
}

export function filterSupplierCatalogProducts(
  uniqueSkus: readonly MergedCatalogSkuOption[],
  supplierCatalog: readonly SupplierSkuCatalogItemDTO[],
): FilteredSupplierCatalogResult {
  const catalogEntryBySkuKey = new Map<string, SupplierSkuCatalogItemDTO>();
  for (const item of supplierCatalog) {
    if (item.isActive === false) continue;
    const idTrim = item.skuId?.trim();
    if (idTrim) {
      catalogEntryBySkuKey.set(idTrim, item);
      catalogEntryBySkuKey.set(idTrim.toUpperCase(), item);
    }
    const codeTrim = item.skuCode?.trim();
    if (codeTrim) {
      catalogEntryBySkuKey.set(codeTrim, item);
      catalogEntryBySkuKey.set(codeTrim.toUpperCase(), item);
    }
  }

  const supplierSkus: MergedCatalogSkuOption[] = [];
  const assignedProductMap = new Map<
    string,
    {
      productName: string;
      productStatus: string;
      primarySku: MergedCatalogSkuOption;
      entries: SupplierSkuCatalogItemDTO[];
      skus: MergedCatalogSkuOption[];
    }
  >();
  const allNonArchivedProductMap = new Map<
    string,
    {
      productName: string;
      productStatus: string;
      primarySku: MergedCatalogSkuOption;
      skus: MergedCatalogSkuOption[];
    }
  >();

  for (const sku of uniqueSkus) {
    const st = (sku.productStatus || 'PUBLISHED').trim().toUpperCase();
    if (st === 'ARCHIVED' || sku.hasCatalogMeta === false) {
      continue;
    }
    const pid = (sku.productId || '').trim();
    const pname = (sku.productName || sku.skuCode || sku.skuId).trim();
    if (!pid || !pname) continue;

    const allGroup = allNonArchivedProductMap.get(pid);
    if (!allGroup) {
      allNonArchivedProductMap.set(pid, {
        productName: pname,
        productStatus: st,
        primarySku: sku,
        skus: [sku],
      });
    } else {
      allGroup.skus.push(sku);
    }

    const codeTrim = (sku.skuCode || '').trim();
    const matchedEntry =
      catalogEntryBySkuKey.get(sku.skuId) ??
      catalogEntryBySkuKey.get(sku.skuId.toUpperCase()) ??
      (codeTrim
        ? (catalogEntryBySkuKey.get(codeTrim) ??
          catalogEntryBySkuKey.get(codeTrim.toUpperCase()))
        : undefined);

    if (!matchedEntry) continue;

    supplierSkus.push(sku);
    const group = assignedProductMap.get(pid);
    if (!group) {
      assignedProductMap.set(pid, {
        productName: pname,
        productStatus: st,
        primarySku: sku,
        entries: [matchedEntry],
        skus: [sku],
      });
    } else {
      group.entries.push(matchedEntry);
      group.skus.push(sku);
    }
  }

  const supplierProducts: SupplierVisualProductCardItem[] = Array.from(
    assignedProductMap.entries(),
  ).map(([productId, g]) => {
    const colors = new Set<string>();
    const sizes = new Set<string>();
    for (const s of g.skus) {
      if (s.colorName?.trim()) colors.add(s.colorName.trim());
      if (s.sizeCode?.trim()) sizes.add(s.sizeCode.trim().toUpperCase());
    }
    const firstEntry = g.entries[0];
    const minBaseCost = g.entries.reduce((acc, e) => {
      const c = typeof e.baseUnitCostVnd === 'number' ? e.baseUnitCostVnd : 0;
      return c > 0 && (acc === 0 || c < acc) ? c : acc;
    }, 0);
    const tierByMin = new Map<number, SupplierPriceTierDto>();
    for (const e of g.entries) {
      for (const t of e.priceTiers ?? []) {
        const existing = tierByMin.get(t.minQty);
        if (!existing || t.unitCostVnd < existing.unitCostVnd) {
          tierByMin.set(t.minQty, t);
        }
      }
    }
    const sortedTiers = Array.from(tierByMin.values()).sort(
      (a, b) => a.minQty - b.minQty,
    );

    return {
      productId,
      productName: g.productName,
      productStatus: g.productStatus,
      primarySkuId: g.primarySku.skuId,
      primarySkuCode: g.primarySku.skuCode || g.primarySku.skuId,
      thumbnailUrl: g.primarySku.thumbnailUrl ?? null,
      skuCount: g.skus.length,
      colorCount: Math.max(1, colors.size),
      sizeCount: Math.max(1, sizes.size),
      moq: firstEntry?.moq ?? 10,
      leadTimeDays: firstEntry?.leadTimeDays ?? 7,
      baseUnitCostVnd: minBaseCost,
      priceTiers: sortedTiers,
      skus: g.skus,
    };
  });

  const unassignedProducts = Array.from(allNonArchivedProductMap.entries())
    .filter(([productId]) => !assignedProductMap.has(productId))
    .map(([productId, g]) => ({
      productId,
      productName: g.productName,
      productStatus: g.productStatus,
      primarySkuId: g.primarySku.skuId,
      primarySkuCode: g.primarySku.skuCode || g.primarySku.skuId,
      thumbnailUrl: g.primarySku.thumbnailUrl ?? null,
      retailPriceVnd: g.primarySku.retailPriceVnd ?? 0,
      skus: g.skus,
    }));

  return {
    supplierSkus,
    supplierProducts,
    unassignedProducts,
    catalogEntryBySkuKey,
  };
}

export interface SupplierProposalDraftInput {
  productName: string;
  categorySlug: string;
  categoryId?: string;
  supplierSkuCode?: string;
  fabricComposition?: string;
  proposedUnitCostVnd: number;
  moq: number;
  readyStockQty: number;
  leadTimeDays: number;
  colors: Array<{ name: string; hex?: string }>;
  sizes: string[];
  priceTiers: Array<{ minQty: number; maxQty?: number | null; unitCostVnd: number }>;
  primaryImageUrl?: string;
  supplierNote?: string;
}

function splitCsvLineRespectingQuotes(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

export function buildAdminSupplierProposalCsvTemplate(): string {
  const header = [
    'Tên mẫu sản phẩm',
    'Mã danh mục (slug)',
    'Mã mẫu tại xưởng',
    'Chất liệu vải',
    'Bảng màu (ngăn bởi |)',
    'Dải kích cỡ (ngăn bởi |)',
    'Giá sỉ cơ bản (VND)',
    'Giá sỉ từ 30 chiếc (VND)',
    'Giá sỉ từ 100 chiếc (VND)',
    'Đặt tối thiểu MOQ',
    'Tồn sẵn tại xưởng',
    'Thời gian giao (ngày)',
    'Ghi chú xưởng',
  ].join(',');
  const commentGuide =
    '# Dòng bắt đầu bằng dấu # là dòng hướng dẫn mẫu (sẽ tự động bỏ qua khi tải lên). Điền dữ liệu thật bên dưới:';
  const sampleRow = `# ${[
    '"Áo Sơ Mi Linen Cổ Tàu Dài Tay"',
    'ao-so-mi',
    'XM-LN-204',
    '"100% Linen tự nhiên 185gsm"',
    '"Trắng Kem|Xanh Navy"',
    '"S|M|L|XL"',
    '285000',
    '265000',
    '245000',
    '20',
    '40',
    '7',
    '"Hàng may kỹ đường chỉ đôi"',
  ].join(',')}`;
  return `\uFEFF${header}\n${commentGuide}\n${sampleRow}\n`;
}

export function parseAdminSupplierProposalsCsv(rawCsv: string): {
  items: SupplierProposalDraftInput[];
  errors: string[];
} {
  const cleaned = rawCsv.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  if (lines.length <= 1) {
    return {
      items: [],
      errors: ['Tệp CSV chưa có dòng dữ liệu mẫu sản phẩm nào bên dưới dòng tiêu đề.'],
    };
  }

  const items: SupplierProposalDraftInput[] = [];
  const errors: string[] = [];

  for (let idx = 1; idx < lines.length; idx += 1) {
    const rowNo = idx + 1;
    const cols = splitCsvLineRespectingQuotes(lines[idx]!);
    const productName = (cols[0] || '').trim();
    const categorySlug = (cols[1] || 'ao-thun').trim();
    const supplierSkuCode = (cols[2] || '').trim();
    const fabricComposition = (cols[3] || '').trim();
    const rawColors = (cols[4] || 'Đen').trim();
    const rawSizes = (cols[5] || 'M|L|XL').trim();
    const baseCost = Number.parseInt((cols[6] || '').replace(/[^\d]/g, ''), 10);
    const tier30Cost = Number.parseInt((cols[7] || '').replace(/[^\d]/g, ''), 10);
    const tier100Cost = Number.parseInt((cols[8] || '').replace(/[^\d]/g, ''), 10);
    const moq = Number.parseInt((cols[9] || '10').replace(/[^\d]/g, ''), 10) || 10;
    const readyStock =
      Number.parseInt((cols[10] || '0').replace(/[^\d]/g, ''), 10) || 0;
    const leadDays =
      Number.parseInt((cols[11] || '7').replace(/[^\d]/g, ''), 10) || 7;
    const supplierNote = (cols[12] || '').trim();

    if (productName.length < 2) {
      errors.push(`Dòng ${rowNo}: Thiếu tên mẫu sản phẩm (tối thiểu 2 ký tự).`);
      continue;
    }
    if (!Number.isFinite(baseCost) || baseCost <= 0) {
      errors.push(`Dòng ${rowNo} (${productName}): Giá sỉ cơ bản phải lớn hơn 0₫.`);
      continue;
    }

    const colors = rawColors
      .split(/[|;/]/)
      .map((c) => c.trim())
      .filter(Boolean)
      .slice(0, 12)
      .map((name) => ({ name }));
    const sizes = rawSizes
      .split(/[|;/]/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
      .slice(0, 16);

    if (colors.length === 0 || sizes.length === 0) {
      errors.push(`Dòng ${rowNo} (${productName}): Cần ít nhất 1 màu và 1 kích cỡ.`);
      continue;
    }

    const priceTiers: Array<{
      minQty: number;
      maxQty?: number | null;
      unitCostVnd: number;
    }> = [];
    const has30 = Number.isFinite(tier30Cost) && tier30Cost > 0;
    const has100 = Number.isFinite(tier100Cost) && tier100Cost > 0;
    if (has30) {
      priceTiers.push({
        minQty: 30,
        maxQty: has100 ? 99 : null,
        unitCostVnd: tier30Cost,
      });
    }
    if (has100) {
      priceTiers.push({
        minQty: 100,
        maxQty: null,
        unitCostVnd: tier100Cost,
      });
    }

    items.push({
      productName,
      categorySlug: categorySlug || 'ao-thun',
      ...(supplierSkuCode ? { supplierSkuCode } : {}),
      ...(fabricComposition ? { fabricComposition } : {}),
      proposedUnitCostVnd: baseCost,
      moq: Math.max(1, moq),
      readyStockQty: Math.max(0, readyStock),
      leadTimeDays: Math.min(180, Math.max(1, leadDays)),
      colors,
      sizes,
      priceTiers,
      ...(supplierNote ? { supplierNote } : {}),
    });
  }

  return { items, errors };
}
