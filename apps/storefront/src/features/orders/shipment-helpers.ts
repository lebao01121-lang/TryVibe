import {
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  ShipmentStatus,
  ShippingMethod,
} from '@atelier/contracts';

export const ORDER_TIMELINE_STEPS: ReadonlyArray<{
  status: OrderStatus;
  label: string;
  desc: string;
}> = [
  {
    status: OrderStatus.PENDING_RESERVATION,
    label: 'Khởi tạo',
    desc: 'Giữ tồn kho tại xưởng',
  },
  {
    status: OrderStatus.AWAITING_PAYMENT,
    label: 'Chờ thanh toán',
    desc: 'Đang đối soát VietQR / Cổng thanh toán',
  },
  {
    status: OrderStatus.CONFIRMED,
    label: 'Đã xác nhận',
    desc: 'Thanh toán & giữ hàng thành công',
  },
  {
    status: OrderStatus.PACKING,
    label: 'Đang đóng gói',
    desc: 'Là hơi, gắn thiệp & chụp ảnh hộp quà',
  },
  {
    status: OrderStatus.SHIPPED,
    label: 'Đang giao vận',
    desc: 'Đã bàn giao cho đơn vị vận chuyển',
  },
  {
    status: OrderStatus.DELIVERED,
    label: 'Đã giao',
    desc: 'Mở khóa Đổi size 1 chạm & Đánh giá độ vừa',
  },
];

export const COD_TIMELINE_STEP_DESC: Partial<Record<OrderStatus, string>> = {
  [OrderStatus.AWAITING_PAYMENT]: 'Trả tiền khi nhận hàng',
  [OrderStatus.CONFIRMED]: 'Đã giữ hàng, chưa thanh toán',
};

export function getOrderTimelineStepDesc(
  step: { status: OrderStatus; desc: string },
  paymentMethod?: string | null,
): string {
  return (
    (paymentMethod === PaymentMethod.COD && COD_TIMELINE_STEP_DESC[step.status]) ||
    step.desc
  );
}

export function getOrderTimelineIndex(status: OrderStatus): number {
  if (status === OrderStatus.COMPLETED) return ORDER_TIMELINE_STEPS.length - 1;
  return ORDER_TIMELINE_STEPS.findIndex((step) => step.status === status);
}

export const ORDER_STATUS_LABELS_VI: Record<OrderStatus, string> = {
  [OrderStatus.PENDING_RESERVATION]: 'Đang giữ tồn kho',
  [OrderStatus.FAILED_OUT_OF_STOCK]: 'Hết hàng khi giữ kho',
  [OrderStatus.AWAITING_PAYMENT]: 'Chờ thanh toán',
  [OrderStatus.CONFIRMED]: 'Đã xác nhận',
  [OrderStatus.PACKING]: 'Đang đóng gói tại TryVibe Fashion Store',
  [OrderStatus.SHIPPED]: 'Đang giao vận',
  [OrderStatus.DELIVERED]: 'Đã giao thành công',
  [OrderStatus.COMPLETED]: 'Hoàn tất',
  [OrderStatus.CANCELLED]: 'Đã hủy',
  [OrderStatus.LATE_PAYMENT_NEEDS_REFUND]: 'Thanh toán trễ — Chờ hoàn tiền tự động',
};

export const SHIPMENT_STATUS_LABELS_VI: Record<string, string> = {
  [ShipmentStatus.READY_TO_PICK]: 'Chờ lấy hàng tại kho',
  [ShipmentStatus.PICKED]: 'Đơn vị vận chuyển đã lấy hàng',
  [ShipmentStatus.IN_TRANSIT]: 'Đang trung chuyển giao hàng',
  [ShipmentStatus.DELIVERED]: 'Đã giao tận tay khách hàng',
  [ShipmentStatus.DELIVERY_FAILED]: 'Giao không thành công — Đang xử lý',
  CANCELLED: 'Đã hủy vận đơn',
};

export const CARRIER_LABELS_VI: Record<string, { label: string; badgeClass: string }> = {
  [ShippingMethod.GHN]: {
    label: 'Giao Hàng Nhanh (GHN)',
    badgeClass: 'border-orange-300/70 bg-orange-50 text-orange-900',
  },
  [ShippingMethod.GHTK]: {
    label: 'Giao Hàng Tiết Kiệm (GHTK)',
    badgeClass: 'border-emerald-300/70 bg-emerald-50 text-emerald-900',
  },
  [ShippingMethod.AHAMOVE_2H]: {
    label: 'AhaMove Hỏa tốc 2h',
    badgeClass: 'border-amber-400/70 bg-amber-50 text-amber-950',
  },
  [ShippingMethod.VIETTEL_POST]: {
    label: 'ViettelPost',
    badgeClass: 'border-rose-300/75 bg-rose-50 text-rose-900',
  },
  VIETTELPOST: {
    label: 'ViettelPost',
    badgeClass: 'border-rose-300/75 bg-rose-50 text-rose-900',
  },
  VTP: {
    label: 'ViettelPost',
    badgeClass: 'border-rose-300/75 bg-rose-50 text-rose-900',
  },
  [ShippingMethod.PICKUP]: {
    label: 'Nhận tại Showroom TryVibe Fashion Store',
    badgeClass: 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]',
  },
  SHOWROOM_PICKUP: {
    label: 'Nhận tại Showroom TryVibe Fashion Store',
    badgeClass: 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]',
  },
};

export const PAYMENT_METHOD_LABELS_VI: Record<string, string> = {
  [PaymentMethod.VIETQR]: 'Chuyển khoản VietQR / SePay',
  [PaymentMethod.VNPAY]: 'Cổng thanh toán VNPay',
  [PaymentMethod.MOMO]: 'Ví MoMo',
  [PaymentMethod.COD]: 'Thanh toán khi nhận hàng (COD)',
  [PaymentMethod.CASH]: 'Tiền mặt tại Showroom (POS)',
  [PaymentMethod.POS_CARD]: 'Thẻ POS tại Showroom',
};

export const ORDER_CHANNEL_LABELS_VI: Record<string, string> = {
  [OrderChannel.STOREFRONT]: 'Đặt trực tuyến · Website',
  [OrderChannel.SHOWROOM_POS]: 'Mua tại cửa hàng',
  [OrderChannel.TELESALE]: 'Đặt qua Tư vấn viên',
  [OrderChannel.ZALO_OA]: 'Đặt qua Zalo OA',
  [OrderChannel.DRAFT]: 'Đơn nháp TryVibe',
};

const WAREHOUSE_LABELS_VI: Record<string, string> = {
  CENTRAL_WH: 'Kho Trung Tâm',
  CENTRAL_WAREHOUSE: 'Kho Trung Tâm',
  WH_CENTRAL: 'Kho Trung Tâm',
  MAIN_WAREHOUSE: 'Kho Trung Tâm',
  CENTRAL: 'Kho Trung Tâm',
  WH_HN_CENTRAL: 'Kho Trung tâm Hà Nội',
  HN_CENTRAL: 'Kho Trung tâm Hà Nội',
  CENTRAL_HN: 'Kho Trung tâm Hà Nội',
  HN_FLAGSHIP: 'Showroom Hà Nội',
  HN_ATELIER: 'Showroom TryVibe Hà Nội',
  SHOWROOM_HN: 'Showroom TryVibe Hà Nội',
  WH_HN: 'Showroom TryVibe Hà Nội',
  HCM_THAO_DIEN: 'Showroom Thảo Điền TP.HCM',
  SHOWROOM_THAO_DIEN: 'Showroom Thảo Điền TP.HCM',
  WH_HCM_SHOWROOM: 'Showroom TP. Hồ Chí Minh',
  HCM_SHOWROOM: 'Showroom TP. Hồ Chí Minh',
  SHOWROOM_HCM: 'Showroom TP. Hồ Chí Minh',
  WH_HCM: 'Showroom TP. Hồ Chí Minh',
  WH_DN_SHOWROOM: 'Showroom Đà Nẵng',
  SHOWROOM_DN: 'Showroom Đà Nẵng',
  DN_SHOWROOM: 'Showroom Đà Nẵng',
};

export function formatWarehouseLabel(code: string | null | undefined): string {
  if (!code) return 'Kho TryVibe';
  const key = code.trim().toUpperCase();
  return WAREHOUSE_LABELS_VI[key] ?? `Kho ${code}`;
}

export function sanitizeCustomerTrackingTextVi(
  raw: string | null | undefined,
): string {
  if (!raw) return '';
  let out = raw
    .replace(/\s*\((?:SANDBOX_LOCAL|MANUAL_OVERRIDE|SANDBOX)\)/gi, '')
    .replace(
      /\bkho\s+([A-Z0-9_]{3,})\b/gi,
      (match, code: string) => WAREHOUSE_LABELS_VI[code.toUpperCase()] ?? match,
    );
  for (const [code, label] of Object.entries(WAREHOUSE_LABELS_VI)) {
    out = out.replace(new RegExp(`\\b${code}\\b`, 'gi'), label);
  }
  return out.replace(/\bkho\s+Kho\b/g, 'Kho').trim();
}

export function formatCarrierBadge(carrier: string | null | undefined): {
  label: string;
  badgeClass: string;
} {
  if (!carrier) {
    return {
      label: 'Vận chuyển TryVibe',
      badgeClass: 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]',
    };
  }
  const key = carrier.trim().toUpperCase();
  return (
    CARRIER_LABELS_VI[key] ?? {
      label: carrier,
      badgeClass: 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]',
    }
  );
}

export function formatShipmentStatusVi(status: string | null | undefined): string {
  if (!status) return 'Đang xử lý';
  const key = status.trim().toUpperCase();
  return SHIPMENT_STATUS_LABELS_VI[key] ?? status;
}

export function formatPaymentMethodVi(method: string | null | undefined): string {
  if (!method) return '—';
  const key = method.trim().toUpperCase();
  return PAYMENT_METHOD_LABELS_VI[key] ?? method;
}

export interface OrderItemQtyPricingLike {
  qty: number;
  cancelledQty?: number | null;
  unitPriceVnd: number;
}

export function computeActiveOrderItemQty(
  item: Pick<OrderItemQtyPricingLike, 'qty' | 'cancelledQty'>,
): number {
  const qty = Number.isFinite(item.qty) ? Math.max(0, Math.trunc(item.qty)) : 0;
  const cancelled = Number.isFinite(item.cancelledQty)
    ? Math.max(0, Math.trunc(item.cancelledQty ?? 0))
    : 0;
  return Math.max(0, qty - cancelled);
}

export function computeActiveOrderItemLineTotalVnd(
  item: OrderItemQtyPricingLike,
): number {
  const unitPrice = Number.isFinite(item.unitPriceVnd)
    ? Math.max(0, Math.round(item.unitPriceVnd))
    : 0;
  return unitPrice * computeActiveOrderItemQty(item);
}

export function filterActiveReceiptFallbackItems<
  T extends OrderItemQtyPricingLike,
  R,
>(
  items: ReadonlyArray<T>,
  mapper: (item: T, activeQty: number, index: number) => R,
): R[] {
  const out: R[] = [];
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!;
    const activeQty = computeActiveOrderItemQty(item);
    if (activeQty <= 0) continue;
    out.push(mapper(item, activeQty, idx));
  }
  return out;
}
