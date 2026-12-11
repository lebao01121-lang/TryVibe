import {
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  ShipmentStatus,
  ShippingMethod,
} from '@atelier/contracts';

export const ORDER_STATUS_LABELS_VI: Record<OrderStatus, string> = {
  [OrderStatus.PENDING_RESERVATION]: 'Đang giữ tồn kho',
  [OrderStatus.FAILED_OUT_OF_STOCK]: 'Hết hàng khi giữ kho',
  [OrderStatus.AWAITING_PAYMENT]: 'Chờ thanh toán',
  [OrderStatus.CONFIRMED]: 'Đã xác nhận',
  [OrderStatus.PACKING]: 'Đang đóng gói tại Atelier',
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
    label: 'Nhận tại Showroom Atelier',
    badgeClass: 'border-[#B08A4A]/50 bg-[#F4EBDA] text-[#5C431C]',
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
  [OrderChannel.STOREFRONT]: 'Trực tuyến · Storefront',
  [OrderChannel.SHOWROOM_POS]: 'Tại quầy · Showroom POS',
  [OrderChannel.TELESALE]: 'Tư vấn riêng · Telesale',
  [OrderChannel.ZALO_OA]: 'Zalo OA Concierge',
  [OrderChannel.DRAFT]: 'Đơn nháp TryVibe',
};

const WAREHOUSE_LABELS_VI: Record<string, string> = {
  WH_HN_CENTRAL: 'Kho Trung tâm Hà Nội',
  CENTRAL_HN: 'Kho Trung tâm Hà Nội',
  HN_ATELIER: 'Showroom TryVibe Hà Nội',
  WH_HCM_SHOWROOM: 'Showroom TP. Hồ Chí Minh',
  HCM_SHOWROOM: 'Showroom TP. Hồ Chí Minh',
  WH_DN_SHOWROOM: 'Showroom Đà Nẵng',
};

export function formatWarehouseLabel(code: string | null | undefined): string {
  if (!code) return 'Kho TryVibe';
  const key = code.trim().toUpperCase();
  return WAREHOUSE_LABELS_VI[key] ?? `Kho ${code}`;
}

export function formatCarrierBadge(carrier: string | null | undefined): {
  label: string;
  badgeClass: string;
} {
  if (!carrier) {
    return {
      label: 'Vận chuyển TryVibe',
      badgeClass: 'border-[#B08A4A]/45 bg-[#FBF7EF] text-[#5C431C]',
    };
  }
  const key = carrier.trim().toUpperCase();
  return (
    CARRIER_LABELS_VI[key] ?? {
      label: carrier,
      badgeClass: 'border-[#B08A4A]/45 bg-[#FBF7EF] text-[#5C431C]',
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
