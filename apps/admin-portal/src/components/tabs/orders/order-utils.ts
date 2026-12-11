'use client';

import {
  CodReconciliationStatus,
  CodSettlementMatchStatus,
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  RmaReasonCode,
  RmaStatus,
  RmaType,
  ShipmentStatus,
  ShippingMethod,
  type MediaAssetDto,
  type OrderDTO,
  type OrderShipmentDTO,
} from '@atelier/contracts';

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

export const ORDER_STATUS_STYLE: Record<
  OrderStatus,
  { label: string; cls: string }
> = {
  [OrderStatus.PENDING_RESERVATION]: {
    label: 'Chờ giữ tồn',
    cls: 'border-[#B08A4A]/40 bg-[#FBF7EF] text-[#7A6A5B]',
  },
  [OrderStatus.FAILED_OUT_OF_STOCK]: {
    label: 'Hết hàng',
    cls: 'border-[#8B2E2E]/40 bg-[#FFF5F4] text-[#8B2E2E]',
  },
  [OrderStatus.AWAITING_PAYMENT]: {
    label: 'Chờ thanh toán',
    cls: 'border-[#D9822B]/45 bg-[#FFF6E5] text-[#9A5B13]',
  },
  [OrderStatus.CONFIRMED]: {
    label: 'Đã xác nhận',
    cls: 'border-[#2E6B47]/40 bg-[#F2FBF6] text-[#1E4B32]',
  },
  [OrderStatus.PACKING]: {
    label: 'Đang đóng gói',
    cls: 'border-[#B08A4A]/55 bg-[#FFF8EB] text-[#8A5A12]',
  },
  [OrderStatus.SHIPPED]: {
    label: 'Đang giao vận',
    cls: 'border-[#2E5A8B]/40 bg-[#F2F7FC] text-[#1E4066]',
  },
  [OrderStatus.DELIVERED]: {
    label: 'Đã giao',
    cls: 'border-[#2E6B47]/50 bg-[#EBF9F1] text-[#1E4B32]',
  },
  [OrderStatus.COMPLETED]: {
    label: 'Hoàn tất',
    cls: 'border-[#1C1410]/30 bg-[#1C1410] text-[#EBCF8F]',
  },
  [OrderStatus.CANCELLED]: {
    label: 'Đã hủy',
    cls: 'border-[#7A6A5B]/35 bg-[#F4EBDA]/60 text-[#5C4B41]',
  },
  [OrderStatus.LATE_PAYMENT_NEEDS_REFUND]: {
    label: 'THANH TOÁN TRỄ · CẦN HOÀN TIỀN',
    cls: 'border-[#8B2E2E] bg-[#8B2E2E] text-white font-semibold',
  },
};

export const ORDER_CHANNEL_LABELS: Record<OrderChannel, string> = {
  [OrderChannel.STOREFRONT]: 'Website',
  [OrderChannel.SHOWROOM_POS]: 'Tại quầy POS',
  [OrderChannel.TELESALE]: 'Telesale',
  [OrderChannel.ZALO_OA]: 'Zalo OA',
  [OrderChannel.DRAFT]: 'Đơn nháp',
  [OrderChannel.KOL_SEEDING]: 'Tặng mẫu KOL (0₫)',
};

export const SHIPPING_METHOD_LABELS: Record<ShippingMethod, string> = {
  [ShippingMethod.GHN]: 'GHN',
  [ShippingMethod.GHTK]: 'GHTK',
  [ShippingMethod.AHAMOVE_2H]: 'AhaMove 2H',
  [ShippingMethod.VIETTEL_POST]: 'ViettelPost',
  [ShippingMethod.PICKUP]: 'Nhận tại cửa hàng',
};

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  [PaymentMethod.CASH]: 'Tiền mặt',
  [PaymentMethod.POS_CARD]: 'Quẹt thẻ',
  [PaymentMethod.VIETQR]: 'Chuyển khoản QR',
  [PaymentMethod.VNPAY]: 'VNPay',
  [PaymentMethod.MOMO]: 'MoMo',
  [PaymentMethod.COD]: 'Thu hộ COD',
};

export const COD_RECONCILIATION_STYLE: Record<
  CodReconciliationStatus,
  { label: string; cls: string }
> = {
  [CodReconciliationStatus.NOT_APPLICABLE]: {
    label: 'Không thu hộ',
    cls: 'border-[#7A6A5B]/30 bg-white text-[#7A6A5B]',
  },
  [CodReconciliationStatus.UNRECONCILED]: {
    label: 'Chưa đối soát',
    cls: 'border-[#D9822B]/40 bg-[#FFF6E5] text-[#9A5B13]',
  },
  [CodReconciliationStatus.MATCHED]: {
    label: 'Đã khớp tiền',
    cls: 'border-[#2E6B47]/40 bg-[#F2FBF6] text-[#1E4B32]',
  },
  [CodReconciliationStatus.VARIANCE]: {
    label: 'Chênh lệch tiền',
    cls: 'border-[#8B2E2E]/45 bg-[#FFF5F4] text-[#8B2E2E]',
  },
  [CodReconciliationStatus.AMOUNT_MISMATCH]: {
    label: 'Lệch tiền thu hộ',
    cls: 'border-[#8B2E2E]/45 bg-[#FFF5F4] text-[#8B2E2E]',
  },
  [CodReconciliationStatus.COD_REMITTED]: {
    label: 'Đã chốt thu hộ',
    cls: 'border-[#2E6B47]/50 bg-[#EBF9F1] text-[#1E4B32] font-semibold',
  },
};

export const COD_LINE_MATCH_STYLE: Record<
  CodSettlementMatchStatus,
  { label: string; cls: string }
> = {
  [CodSettlementMatchStatus.MATCHED]: {
    label: 'Khớp tiền',
    cls: 'border-[#2E6B47]/40 bg-[#F2FBF6] text-[#1E4B32]',
  },
  [CodSettlementMatchStatus.AMOUNT_MISMATCH]: {
    label: 'Lệch tiền',
    cls: 'border-[#8B2E2E]/45 bg-[#FFF5F4] text-[#8B2E2E]',
  },
  [CodSettlementMatchStatus.NOT_FOUND]: {
    label: 'Không thấy vận đơn',
    cls: 'border-[#D9822B]/45 bg-[#FFF6E5] text-[#9A5B13]',
  },
  [CodSettlementMatchStatus.ALREADY_SETTLED]: {
    label: 'Đã chốt trước đó',
    cls: 'border-[#7A6A5B]/35 bg-[#F4EBDA]/60 text-[#5C4B41]',
  },
};

export const SHIPMENT_STATUS_STYLE: Record<
  string,
  { label: string; cls: string }
> = {
  [ShipmentStatus.READY_TO_PICK]: {
    label: 'Chờ lấy hàng',
    cls: 'border-[#D9822B]/40 bg-[#FFF6E5] text-[#9A5B13]',
  },
  [ShipmentStatus.PICKED]: {
    label: 'Đã bàn giao',
    cls: 'border-[#2E5A8B]/40 bg-[#F2F7FC] text-[#1E4066]',
  },
  [ShipmentStatus.IN_TRANSIT]: {
    label: 'Đang giao hàng',
    cls: 'border-[#2E5A8B]/40 bg-[#F2F7FC] text-[#1E4066]',
  },
  [ShipmentStatus.DELIVERED]: {
    label: 'Đã giao',
    cls: 'border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32]',
  },
  [ShipmentStatus.DELIVERY_FAILED]: {
    label: 'Giao thất bại',
    cls: 'border-[#8B2E2E]/45 bg-[#FFF5F4] text-[#8B2E2E]',
  },
  CANCELLED: {
    label: 'Đã hủy kiện',
    cls: 'border-[#7A6A5B]/35 bg-[#F4EBDA]/60 text-[#5C4B41]',
  },
  RETURNED: {
    label: 'Hoàn về kho',
    cls: 'border-[#8B2E2E]/40 bg-[#FFF5F4] text-[#8B2E2E]',
  },
};

export const RMA_STATUS_STYLE: Record<
  RmaStatus,
  { label: string; cls: string }
> = {
  [RmaStatus.RMA_REQUESTED]: {
    label: 'Chờ duyệt',
    cls: 'border-[#D9822B]/45 bg-[#FFF6E5] text-[#9A5B13]',
  },
  [RmaStatus.RMA_APPROVED]: {
    label: 'Đã duyệt',
    cls: 'border-[#2E5A8B]/40 bg-[#F2F7FC] text-[#1E4066]',
  },
  [RmaStatus.EXCHANGE_RESERVED]: {
    label: 'Đã giữ hàng đổi',
    cls: 'border-[#B08A4A]/50 bg-[#FFF8EB] text-[#8A5A12]',
  },
  [RmaStatus.INSTANT_2WAY_DISPATCHED]: {
    label: 'Đang đổi 2 chiều',
    cls: 'border-[#2E5A8B]/40 bg-[#F2F7FC] text-[#1E4066]',
  },
  [RmaStatus.RETURN_IN_TRANSIT]: {
    label: 'Hàng hoàn đang về',
    cls: 'border-[#2E5A8B]/40 bg-[#F2F7FC] text-[#1E4066]',
  },
  [RmaStatus.QC_INSPECTING]: {
    label: 'Đang kiểm định',
    cls: 'border-[#B08A4A]/50 bg-[#FFF8EB] text-[#8A5A12]',
  },
  [RmaStatus.QC_PASSED]: {
    label: 'Đạt kiểm định',
    cls: 'border-[#2E6B47]/45 bg-[#F2FBF6] text-[#1E4B32]',
  },
  [RmaStatus.QC_FAILED]: {
    label: 'Không đạt kiểm định',
    cls: 'border-[#8B2E2E]/45 bg-[#FFF5F4] text-[#8B2E2E]',
  },
  [RmaStatus.EXCHANGE_SHIPPED]: {
    label: 'Đã gửi hàng đổi',
    cls: 'border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32]',
  },
  [RmaStatus.REFUND_PROCESSING]: {
    label: 'Đang hoàn tiền',
    cls: 'border-[#D9822B]/45 bg-[#FFF6E5] text-[#9A5B13]',
  },
  [RmaStatus.RMA_COMPLETED]: {
    label: 'Hoàn tất đổi trả',
    cls: 'border-[#1C1410]/30 bg-[#1C1410] text-[#EBCF8F]',
  },
  [RmaStatus.RMA_REJECTED]: {
    label: 'Đã từ chối',
    cls: 'border-[#8B2E2E]/50 bg-[#8B2E2E] text-white',
  },
};

export function formatCancelReasonVi(reason: string | null | undefined): string {
  if (!reason) return '';
  const trimmed = reason.trim();
  const normalized = trimmed.toUpperCase();
  const map: Record<string, string> = {
    LATE_PAYMENT_AUTO_REFUND:
      'Tự hủy & hoàn tiền do thanh toán quá hạn 15 phút',
    LATE_PAYMENT_NEEDS_REFUND: 'Thanh toán sau khi hết hạn 15 phút (cần hoàn tiền)',
    PAYMENT_EXPIRED: 'Hết thời hạn thanh toán 15 phút',
    RESERVATION_EXPIRED: 'Hết thời gian giữ hàng 15 phút',
    CUSTOMER_CANCELLED: 'Khách hàng chủ động hủy đơn',
    ADMIN_CANCELLED: 'Quản trị viên hủy đơn',
    OUT_OF_STOCK: 'Hết tồn kho khả dụng',
  };
  return map[normalized] ?? trimmed;
}

export function formatWarehouseLabel(
  code: string | null | undefined,
  warehouses?: ReadonlyArray<{ code: string; name: string }>,
): string {
  if (!code) return 'Kho mặc định';
  const found = warehouses?.find((w) => w.code === code);
  if (found?.name) return found.name;
  return code;
}

export const RMA_TYPE_LABELS: Record<RmaType, string> = {
  [RmaType.SIZE_EXCHANGE]: 'Đổi Size',
  [RmaType.COLOR_EXCHANGE]: 'Đổi Màu',
  [RmaType.RETURN_REFUND]: 'Trả hàng & Hoàn tiền',
};

export const RMA_REASON_LABELS: Record<RmaReasonCode, string> = {
  [RmaReasonCode.SAI_KICH_CO_CHAT]: 'Hơi chật',
  [RmaReasonCode.SAI_KICH_CO_RONG]: 'Hơi rộng',
  [RmaReasonCode.SAI_MAU_MO_TA]: 'Khác màu mô tả',
  [RmaReasonCode.LOI_SAN_XUAT]: 'Lỗi sản xuất',
  [RmaReasonCode.KHAC]: 'Lý do khác',
};

export function resolveOrderPackPhotoUrl(
  order: OrderDTO | null | undefined,
): string | null {
  if (!order) return null;
  const shipments = getOrderShipments(order);
  for (const shipment of shipments) {
    const url = shipment.packPhotoUrl?.trim();
    if (url) {
      return url;
    }
  }
  return null;
}

export const PACK_PHOTO_ALLOWED_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);
export const PACK_PHOTO_MAX_BYTES = 10 * 1024 * 1024;

export async function hasValidPackImageMagicBytes(
  file: File,
): Promise<boolean> {
  try {
    const headerBuf = await file.slice(0, 12).arrayBuffer();
    const bytes = new Uint8Array(headerBuf);
    if (bytes.length < 12) return false;
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return true;
    }
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return true;
    }
    if (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function extractUploadedMediaUrl(
  asset: MediaAssetDto | null,
): string | null {
  if (!asset) return null;
  if (typeof asset.publicUrl === 'string' && asset.publicUrl.trim()) {
    return asset.publicUrl.trim();
  }
  const variants = asset.variants ?? {};
  for (const key of ['preview_url', '960w', '1600w', '720w', '480w']) {
    const entry = variants[key];
    if (typeof entry === 'string' && entry.trim()) {
      return entry.trim();
    }
    if (
      entry &&
      typeof entry === 'object' &&
      'url' in entry &&
      typeof entry.url === 'string' &&
      entry.url.trim()
    ) {
      return entry.url.trim();
    }
  }
  return null;
}

export function getOrderShipments(order: OrderDTO): OrderShipmentDTO[] {
  if (Array.isArray(order.shipments) && order.shipments.length > 0) {
    return order.shipments;
  }
  return order.shipment ? [order.shipment] : [];
}

/**
 * Normalizes a `/api/v1/admin/shipments/:id/qr-svg` response (either raw SVG XML
 * or JSON `{ svg, svgDataUrl }` / `ApiResponse`) into a safe `data:image/svg+xml` URI
 * for `<img src=...>` rendering without `dangerouslySetInnerHTML`.
 */
export function parseRealQrSvgToDataUrl(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('<svg') || trimmed.startsWith('<?xml')) {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(trimmed)}`;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const payload =
      parsed && typeof parsed.data === 'object' && parsed.data !== null
        ? (parsed.data as Record<string, unknown>)
        : parsed;
    if (
      typeof payload.svgDataUrl === 'string' &&
      payload.svgDataUrl.startsWith('data:image/svg+xml')
    ) {
      return payload.svgDataUrl;
    }
    if (typeof payload.svg === 'string' && payload.svg.includes('<svg')) {
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(payload.svg)}`;
    }
  } catch {
    return null;
  }
  return null;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildPrintableInvoiceHtml(
  order: OrderDTO,
  qrDataUrl?: string | null,
): string {
  const shipments = getOrderShipments(order);
  const primaryShipment = shipments[0] ?? null;
  const refCode = primaryShipment?.trackingCode || order.orderCode;
  const addr = order.shippingAddress;
  const fullAddr = [
    addr?.streetLine,
    addr?.wardName,
    addr?.districtName,
    addr?.provinceName,
  ]
    .filter(Boolean)
    .join(', ');
  const totalDiscount =
    (order.comboDiscountVnd || 0) + (order.voucherDiscountVnd || 0);
  const codAmount =
    order.paymentMethod === PaymentMethod.COD
      ? (primaryShipment?.codCollectVnd ?? order.totalAmountVnd)
      : 0;

  const itemRows = order.items
    .map(
      (item, idx) => `
      <tr>
        <td style="padding:8px;border-bottom:1px solid #e5d8c3;text-align:center;">${idx + 1}</td>
        <td style="padding:8px;border-bottom:1px solid #e5d8c3;">
          <strong>${escapeHtml(item.productName)}</strong><br/>
          <span style="font-size:11px;color:#6c5c4e;">SKU: ${escapeHtml(item.skuCode)} · ${escapeHtml(item.colorName)} · Size ${escapeHtml(item.sizeCode)}${item.assignedWarehouseCode ? ` · Kho ${escapeHtml(item.assignedWarehouseCode)}` : ''}</span>
        </td>
        <td style="padding:8px;border-bottom:1px solid #e5d8c3;text-align:center;font-family:monospace;">${item.qty}${item.cancelledQty ? ` (-${item.cancelledQty})` : ''}</td>
        <td style="padding:8px;border-bottom:1px solid #e5d8c3;text-align:right;font-family:monospace;">${FORMAT_VND(item.unitPriceVnd)}</td>
        <td style="padding:8px;border-bottom:1px solid #e5d8c3;text-align:right;font-family:monospace;">${FORMAT_VND(item.netRefundableUnitVnd * Math.max(0, item.qty - (item.cancelledQty ?? 0)))}</td>
      </tr>`,
    )
    .join('');

  const qrBlock = qrDataUrl
    ? `<div style="text-align:center;margin-top:8px;"><img src="${escapeHtml(qrDataUrl)}" alt="ISO/IEC 18004 QR ${escapeHtml(refCode)}" width="96" height="96" style="border:1px solid #EBD9B4;padding:4px;background:#fff;" /></div>`
    : '';

  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <title>Phiếu giao hàng & Hóa đơn - ${escapeHtml(order.orderCode)}</title>
  <style>
    body { font-family: "Be Vietnam Pro", Arial, sans-serif; color: #1C1410; margin: 0; padding: 28px; background: #fff; }
    .sheet { max-width: 780px; margin: 0 auto; border: 1px solid #B08A4A; padding: 28px; }
    .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #1C1410; padding-bottom: 16px; }
    .brand h1 { margin: 0; font-size: 22px; letter-spacing: 0.14em; }
    .brand p { margin: 4px 0 0; font-size: 11px; color: #6c5c4e; }
    .doc-title { text-align: right; }
    .doc-title h2 { margin: 0; font-size: 16px; letter-spacing: 0.08em; }
    .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-top: 18px; font-size: 12px; }
    .box { background: #FBF7EF; border: 1px solid #EBD9B4; padding: 12px; border-radius: 8px; }
    table { width: 100%; border-collapse: collapse; margin-top: 18px; font-size: 12px; }
    th { background: #F4EBDA; color: #5C4B41; text-align: left; padding: 8px; font-size: 10px; text-transform: uppercase; letter-spacing: 0.1em; }
    .totals { margin-top: 16px; margin-left: auto; width: 320px; font-size: 12px; }
    .totals div { display: flex; justify-content: space-between; padding: 4px 0; }
    .totals .grand { border-top: 2px solid #1C1410; margin-top: 6px; padding-top: 8px; font-size: 15px; font-weight: 700; }
    .sigs { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-top: 36px; text-align: center; font-size: 12px; }
    .sig-space { height: 64px; }
    @media print { body { padding: 0; } .sheet { border: none; } }
  </style>
</head>
<body>
  <div class="sheet">
    <div class="header">
      <div class="brand">
        <h1>TRYVIBE FASHION ATELIER</h1>
        <p>Flagship Hà Nội: 28 Tràng Tiền, Hoàn Kiếm · Showroom TP.HCM: 112 Đồng Khởi, Q.1</p>
        <p>Hotline: 1900 6868 · support@tryvibeatelier.vn</p>
      </div>
      <div class="doc-title">
        <h2>PHIẾU GIAO HÀNG KIÊM HÓA ĐƠN</h2>
        <p style="margin:4px 0 0;font-family:monospace;font-size:13px;"><strong>${escapeHtml(order.orderCode)}</strong></p>
        <p style="margin:2px 0 0;font-size:11px;color:#6c5c4e;">Ngày đặt: ${escapeHtml(formatDateTime(order.createdAt))}</p>
        ${qrBlock}
      </div>
    </div>
    <div class="meta">
      <div class="box">
        <div style="font-size:10px;text-transform:uppercase;color:#8A672C;letter-spacing:0.12em;">Thông tin người nhận</div>
        <p style="margin:6px 0 2px;"><strong>${escapeHtml(addr?.recipientName || 'Khách hàng Atelier')}</strong></p>
        <p style="margin:2px 0;">SĐT: ${escapeHtml(addr?.phone || '—')}</p>
        <p style="margin:2px 0;">Địa chỉ: ${escapeHtml(fullAddr || '—')}</p>
        ${order.customerEmail ? `<p style="margin:2px 0;">Email: ${escapeHtml(order.customerEmail)}</p>` : ''}
        ${order.giftNote ? `<p style="margin:6px 0 0;font-style:italic;">Lời chúc quà tặng: "${escapeHtml(order.giftNote)}"</p>` : ''}
      </div>
      <div class="box">
        <div style="font-size:10px;text-transform:uppercase;color:#8A672C;letter-spacing:0.12em;">Vận chuyển &amp; Thanh toán</div>
        <p style="margin:6px 0 2px;">Kênh: <strong>${escapeHtml(order.orderChannel || OrderChannel.STOREFRONT)}</strong> · VC: <strong>${escapeHtml(order.shippingMethod)}</strong></p>
        <p style="margin:2px 0;">Mã vận đơn / Ref: <strong style="font-family:monospace;">${escapeHtml(refCode)}</strong>${shipments.length > 1 ? ` (+${shipments.length - 1} kiện tách kho)` : ''}</p>
        <p style="margin:2px 0;">Kho xuất: <strong style="font-family:monospace;">${escapeHtml(shipments.map((s) => s.warehouseCode).join(', ') || 'CENTRAL_WH')}</strong></p>
        <p style="margin:2px 0;">Thanh toán: <strong>${escapeHtml(order.paymentMethod)}</strong></p>
        <p style="margin:2px 0;">COD thu hộ: <strong style="font-family:monospace;">${FORMAT_VND(codAmount)}</strong></p>
      </div>
    </div>
    <table>
      <thead>
        <tr>
          <th style="text-align:center;width:44px;">STT</th>
          <th>Sản phẩm / Phân loại</th>
          <th style="text-align:center;width:64px;">SL</th>
          <th style="text-align:right;width:110px;">Đơn giá</th>
          <th style="text-align:right;width:120px;">Thành tiền</th>
        </tr>
      </thead>
      <tbody>${itemRows}</tbody>
    </table>
    <div class="totals">
      <div><span>Tạm tính:</span><span style="font-family:monospace;">${FORMAT_VND(order.subtotalVnd)}</span></div>
      ${totalDiscount > 0 ? `<div><span>Giảm giá (${escapeHtml(order.voucherCode || 'Ưu đãi')}):</span><span style="font-family:monospace;">-${FORMAT_VND(totalDiscount)}</span></div>` : ''}
      ${order.packagingPriceVnd > 0 ? `<div><span>Hộp quà Atelier:</span><span style="font-family:monospace;">${FORMAT_VND(order.packagingPriceVnd)}</span></div>` : ''}
      <div><span>Phí vận chuyển:</span><span style="font-family:monospace;">${FORMAT_VND(order.shippingFeeVnd)}</span></div>
      <div class="grand"><span>TỔNG THANH TOÁN:</span><span style="font-family:monospace;">${FORMAT_VND(order.totalAmountVnd)}</span></div>
    </div>
    <div class="sigs">
      <div><strong>Người lập phiếu / Đóng gói</strong><div class="sig-space"></div><span>(Ký &amp; ghi rõ họ tên)</span></div>
      <div><strong>Khách hàng / Người nhận</strong><div class="sig-space"></div><span>(Xác nhận nguyên vẹn &amp; đủ hàng)</span></div>
    </div>
  </div>
</body>
</html>`;
}
