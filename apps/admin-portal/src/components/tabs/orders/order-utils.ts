'use client';

import {
  ExchangePolicy,
  CodReconciliationStatus,
  CodSettlementMatchStatus,
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  Role,
  RmaReasonCode,
  RmaStatus,
  RmaType,
  ShipmentStatus,
  ShippingMethod,
  WarrantyPolicy,
  type MediaAssetDto,
  type OrderDTO,
  type OrderShipmentDTO,
  type RmaRequestDTO,
} from '@atelier/contracts';
import {
  formatDateTimeVi,
  formatVnd,
  maskPhoneForOrderStaff,
  maskStreetAddressForOrderStaff,
} from '@/lib/admin-format';
import { normalizeAdminMediaUrl } from '@/lib/api-client';
import {
  formatHumanSkuDisplay,
  type HumanSkuDisplayMeta,
} from '../procurement/procurement-utils';

export { maskPhoneForOrderStaff, maskStreetAddressForOrderStaff };

export function shouldMaskOrderStaffCustomerPii(
  roles?: readonly Role[],
): boolean {
  if (!roles || roles.length === 0) return true;
  return (
    !roles.includes(Role.SUPER_ADMIN) &&
    !roles.includes(Role.WAREHOUSE_MANAGER)
  );
}

export const FORMAT_VND = (amount: number): string => formatVnd(amount);

export function formatDateTime(iso: string | null | undefined): string {
  return formatDateTimeVi(iso);
}

export const ORDER_STATUS_STYLE: Record<
  OrderStatus,
  { label: string; cls: string }
> = {
  [OrderStatus.PENDING_RESERVATION]: {
    label: 'Chờ giữ tồn',
    cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
  },
  [OrderStatus.FAILED_OUT_OF_STOCK]: {
    label: 'Hết hàng',
    cls: 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300',
  },
  [OrderStatus.AWAITING_PAYMENT]: {
    label: 'Chờ thanh toán',
    cls: 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  },
  [OrderStatus.CONFIRMED]: {
    label: 'Đã xác nhận',
    cls: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  [OrderStatus.PACKING]: {
    label: 'Đang đóng gói',
    cls: 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  },
  [OrderStatus.SHIPPED]: {
    label: 'Đang giao hàng',
    cls: 'border-blue-500/35 bg-blue-500/15 text-blue-700 dark:text-blue-300',
  },
  [OrderStatus.DELIVERED]: {
    label: 'Đã giao',
    cls: 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  [OrderStatus.COMPLETED]: {
    label: 'Hoàn tất',
    cls: 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-semibold',
  },
  [OrderStatus.CANCELLED]: {
    label: 'Đã hủy',
    cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
  },
  [OrderStatus.LATE_PAYMENT_NEEDS_REFUND]: {
    label: 'Thanh toán trễ · Cần hoàn tiền',
    cls: 'border-rose-500/50 bg-rose-500/15 text-rose-700 dark:text-rose-300 font-semibold',
  },
};

export const ORDER_CHANNEL_LABELS: Record<OrderChannel, string> = {
  [OrderChannel.STOREFRONT]: 'Website',
  [OrderChannel.SHOWROOM_POS]: 'Tại quầy POS',
  [OrderChannel.TELESALE]: 'Điện thoại / Telesale',
  [OrderChannel.ZALO_OA]: 'Zalo OA',
  [OrderChannel.TIKTOK_SHOP]: 'TikTok Shop',
  [OrderChannel.SHOPEE_SHOP]: 'Shopee',
  [OrderChannel.FACEBOOK_MESSENGER]: 'Facebook Messenger',
  [OrderChannel.DRAFT]: 'Đơn nháp',
  [OrderChannel.KOL_SEEDING]: 'Tặng mẫu KOL (0₫)',
};

export type OrdersPlatformFilterKey =
  | 'ALL'
  | typeof OrderChannel.STOREFRONT
  | typeof OrderChannel.SHOWROOM_POS
  | typeof OrderChannel.TIKTOK_SHOP
  | typeof OrderChannel.SHOPEE_SHOP
  | typeof OrderChannel.FACEBOOK_MESSENGER
  | typeof OrderChannel.ZALO_OA
  | typeof OrderChannel.TELESALE;

export const ORDERS_PLATFORM_FILTER_OPTIONS: ReadonlyArray<{
  key: OrdersPlatformFilterKey;
  label: string;
}> = [
  { key: 'ALL', label: 'Tất cả' },
  { key: OrderChannel.STOREFRONT, label: 'Website' },
  { key: OrderChannel.SHOWROOM_POS, label: 'Tại quầy POS' },
  { key: OrderChannel.TIKTOK_SHOP, label: 'TikTok Shop' },
  { key: OrderChannel.SHOPEE_SHOP, label: 'Shopee' },
  { key: OrderChannel.FACEBOOK_MESSENGER, label: 'Facebook Messenger' },
  { key: OrderChannel.ZALO_OA, label: 'Zalo OA' },
  { key: OrderChannel.TELESALE, label: 'Điện thoại / Telesale' },
];

export const ORDER_CHANNEL_BADGE_STYLE: Record<
  string,
  { label: string; cls: string }
> = {
  [OrderChannel.STOREFRONT]: {
    label: 'Website',
    cls: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  [OrderChannel.SHOWROOM_POS]: {
    label: 'Tại quầy POS',
    cls: 'border-indigo-500/35 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300',
  },
  [OrderChannel.TIKTOK_SHOP]: {
    label: 'TikTok Shop',
    cls: 'border-fuchsia-500/35 bg-fuchsia-500/12 text-fuchsia-700 dark:text-fuchsia-300',
  },
  [OrderChannel.SHOPEE_SHOP]: {
    label: 'Shopee',
    cls: 'border-orange-500/35 bg-orange-500/12 text-orange-700 dark:text-orange-300',
  },
  [OrderChannel.FACEBOOK_MESSENGER]: {
    label: 'Facebook Messenger',
    cls: 'border-blue-500/35 bg-blue-500/12 text-blue-700 dark:text-blue-300',
  },
  [OrderChannel.ZALO_OA]: {
    label: 'Zalo OA',
    cls: 'border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300',
  },
  [OrderChannel.TELESALE]: {
    label: 'Điện thoại / Telesale',
    cls: 'border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-300',
  },
  O2O: {
    label: 'Giữ đồ cửa hàng',
    cls: 'border-teal-500/35 bg-teal-500/12 text-teal-700 dark:text-teal-300',
  },
  [OrderChannel.KOL_SEEDING]: {
    label: 'Tặng mẫu KOL (0₫)',
    cls: 'border-pink-500/35 bg-pink-500/12 text-pink-700 dark:text-pink-300',
  },
  [OrderChannel.DRAFT]: {
    label: 'Đơn nháp',
    cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
  },
};

export function normalizeCanonicalOrderChannelKey(
  raw?: string | null,
): string {
  const upper = (raw ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!upper || upper === 'WEB_STOREFRONT' || upper === 'WEB' || upper === 'WEBSITE') {
    return OrderChannel.STOREFRONT;
  }
  if (upper === 'POS' || upper === 'COUNTER' || upper === 'IN_STORE') {
    return OrderChannel.SHOWROOM_POS;
  }
  if (upper === 'TIKTOK' || upper === 'TIKTOK_BUSINESS_DM' || upper === 'TTS') {
    return OrderChannel.TIKTOK_SHOP;
  }
  if (upper === 'SHOPEE') {
    return OrderChannel.SHOPEE_SHOP;
  }
  if (
    upper === 'FACEBOOK' ||
    upper === 'FB_MESSENGER' ||
    upper === 'FACEBOOK_COMMENT' ||
    upper === 'FBM' ||
    upper === 'META'
  ) {
    return OrderChannel.FACEBOOK_MESSENGER;
  }
  if (upper === 'ZALO' || upper === 'ZLO' || upper === 'ZOA') {
    return OrderChannel.ZALO_OA;
  }
  if (upper === 'O2O' || upper === 'O2O_RESERVE') {
    return 'O2O';
  }
  return upper;
}

export function resolveOrderChannelBadge(channel?: string | null): {
  key: string;
  label: string;
  cls: string;
} {
  const key = normalizeCanonicalOrderChannelKey(channel);
  const matched =
    ORDER_CHANNEL_BADGE_STYLE[key] ??
    ORDER_CHANNEL_BADGE_STYLE[OrderChannel.STOREFRONT]!;
  return { key, label: matched.label, cls: matched.cls };
}

export function matchesOrderPlatformFilter(
  orderChannel: string | null | undefined,
  filter: OrdersPlatformFilterKey,
): boolean {
  if (filter === 'ALL') return true;
  return normalizeCanonicalOrderChannelKey(orderChannel) === filter;
}

export function resolveChatSourceToOrderChannel(
  sourcePlatform?: string | null,
  chatChannel?: string | null,
): OrderChannel {
  const raw = (sourcePlatform || chatChannel || '').trim().toUpperCase();
  if (
    raw === 'FACEBOOK_MESSENGER' ||
    raw === 'FACEBOOK' ||
    raw === 'FACEBOOK_COMMENT' ||
    raw === 'FB_MESSENGER'
  ) {
    return OrderChannel.FACEBOOK_MESSENGER;
  }
  if (raw === 'ZALO_OA' || raw === 'ZALO') {
    return OrderChannel.ZALO_OA;
  }
  if (raw === 'TIKTOK_SHOP' || raw === 'TIKTOK_BUSINESS_DM') {
    return OrderChannel.TIKTOK_SHOP;
  }
  if (raw === 'SHOPEE_SHOP' || raw === 'SHOPEE') {
    return OrderChannel.SHOPEE_SHOP;
  }
  if (raw === 'WEB_STOREFRONT' || raw === 'STOREFRONT') {
    return OrderChannel.STOREFRONT;
  }
  return OrderChannel.TELESALE;
}

export function sanitizePrefillChatCustomerInfo(input: {
  candidateNames: ReadonlyArray<string | null | undefined>;
  candidatePhones: ReadonlyArray<string | null | undefined>;
}): { customerName: string; customerPhone: string } {
  let customerName = '';
  for (const raw of input.candidateNames) {
    const trimmed = (raw ?? '').trim();
    if (
      !trimmed ||
      trimmed.includes('*') ||
      trimmed.includes('•') ||
      trimmed.includes('·') ||
      /REDACTED/i.test(trimmed) ||
      /^(?:Khách\s+(?:Website|Facebook|Messenger|Zalo|Shopee|TikTok|vãng lai|lẻ|hàng|mới)|Ẩn danh|Guest)\b/i.test(
        trimmed,
      )
    ) {
      continue;
    }
    customerName = trimmed;
    break;
  }

  let customerPhone = '';
  for (const raw of input.candidatePhones) {
    const trimmed = (raw ?? '').trim();
    if (
      !trimmed ||
      trimmed.includes('*') ||
      trimmed.includes('•') ||
      /REDACTED/i.test(trimmed)
    ) {
      continue;
    }
    const digits = trimmed.replace(/\D/g, '');
    if (digits.length >= 8 && digits.length <= 15) {
      customerPhone = trimmed;
      break;
    }
  }

  return { customerName, customerPhone };
}

export const CSKH_CREATE_ORDER_FROM_CHAT_EVENT =
  'atelier:cskh-create-order-from-chat';

export interface CskhCreateOrderFromChatDetail {
  sessionId: string;
  sessionCode?: string | null;
  initialChannel: OrderChannel;
  initialCustomerName?: string;
  initialCustomerPhone?: string;
}

export const SHIPPING_METHOD_LABELS: Record<ShippingMethod, string> = {
  [ShippingMethod.GHN]: 'Giao Hàng Nhanh (GHN)',
  [ShippingMethod.GHTK]: 'Giao Hàng Tiết Kiệm (GHTK)',
  [ShippingMethod.AHAMOVE_2H]: 'Giao hỏa tốc 2 giờ',
  [ShippingMethod.VIETTEL_POST]: 'Viettel Post',
  [ShippingMethod.PICKUP]: 'Nhận tại cửa hàng',
};

export const PAYMENT_METHOD_LABELS: Record<string, string> = {
  [PaymentMethod.CASH]: 'Tiền mặt',
  [PaymentMethod.POS_CARD]: 'Quẹt thẻ',
  [PaymentMethod.VIETQR]: 'VietQR',
  [PaymentMethod.VNPAY]: 'VNPay',
  [PaymentMethod.MOMO]: 'Ví MoMo',
  [PaymentMethod.COD]: 'Thu hộ (COD)',
  RESERVE_IN_STORE: 'Thanh toán tại shop (O2O)',
  SEPAY_QR: 'VietQR',
  BANK_TRANSFER: 'Chuyển khoản',
};

export function cleanOrderColorName(raw: string | null | undefined): string {
  const cleaned = (raw ?? '').replace(/\s+yame\b/gi, '').trim();
  return cleaned || 'Mặc định';
}

export const COD_RECONCILIATION_STYLE: Record<
  CodReconciliationStatus,
  { label: string; cls: string }
> = {
  [CodReconciliationStatus.NOT_APPLICABLE]: {
    label: 'Không thu hộ',
    cls: 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)]',
  },
  [CodReconciliationStatus.UNRECONCILED]: {
    label: 'Chưa đối soát',
    cls: 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  },
  [CodReconciliationStatus.MATCHED]: {
    label: 'Đã khớp tiền',
    cls: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  [CodReconciliationStatus.VARIANCE]: {
    label: 'Chênh lệch tiền',
    cls: 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300',
  },
  [CodReconciliationStatus.AMOUNT_MISMATCH]: {
    label: 'Lệch tiền thu hộ',
    cls: 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300',
  },
  [CodReconciliationStatus.COD_REMITTED]: {
    label: 'Đã chốt thu hộ',
    cls: 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-semibold',
  },
};

export const COD_LINE_MATCH_STYLE: Record<
  CodSettlementMatchStatus,
  { label: string; cls: string }
> = {
  [CodSettlementMatchStatus.MATCHED]: {
    label: 'Khớp tiền',
    cls: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  [CodSettlementMatchStatus.AMOUNT_MISMATCH]: {
    label: 'Lệch tiền',
    cls: 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300',
  },
  [CodSettlementMatchStatus.NOT_FOUND]: {
    label: 'Không thấy vận đơn',
    cls: 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  },
  [CodSettlementMatchStatus.ALREADY_SETTLED]: {
    label: 'Đã chốt trước đó',
    cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
  },
};

export const SHIPMENT_STATUS_STYLE: Record<
  string,
  { label: string; cls: string }
> = {
  [ShipmentStatus.READY_TO_PICK]: {
    label: 'Chờ bưu tá lấy hàng',
    cls: 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  },
  [ShipmentStatus.PICKED]: {
    label: 'Đã bàn giao vận chuyển',
    cls: 'border-blue-500/35 bg-blue-500/15 text-blue-700 dark:text-blue-300',
  },
  [ShipmentStatus.IN_TRANSIT]: {
    label: 'Đang giao hàng',
    cls: 'border-blue-500/35 bg-blue-500/15 text-blue-700 dark:text-blue-300',
  },
  [ShipmentStatus.DELIVERED]: {
    label: 'Đã giao thành công',
    cls: 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  [ShipmentStatus.DELIVERY_FAILED]: {
    label: 'Giao chưa thành công',
    cls: 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300',
  },
  CANCELLED: {
    label: 'Đã hủy kiện',
    cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
  },
  RETURNED: {
    label: 'Hoàn về kho',
    cls: 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300',
  },
};

export const RMA_STATUS_STYLE: Record<
  RmaStatus,
  { label: string; cls: string }
> = {
  [RmaStatus.RMA_REQUESTED]: {
    label: 'Chờ duyệt',
    cls: 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  },
  [RmaStatus.RMA_APPROVED]: {
    label: 'Đã duyệt phiếu',
    cls: 'border-blue-500/35 bg-blue-500/15 text-blue-700 dark:text-blue-300',
  },
  [RmaStatus.EXCHANGE_RESERVED]: {
    label: 'Đã giữ hàng đổi',
    cls: 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  },
  [RmaStatus.INSTANT_2WAY_DISPATCHED]: {
    label: 'Đang đổi 2 chiều',
    cls: 'border-blue-500/35 bg-blue-500/15 text-blue-700 dark:text-blue-300',
  },
  [RmaStatus.RETURN_IN_TRANSIT]: {
    label: 'Hàng hoàn đang về',
    cls: 'border-blue-500/35 bg-blue-500/15 text-blue-700 dark:text-blue-300',
  },
  [RmaStatus.QC_INSPECTING]: {
    label: 'Đang kiểm định',
    cls: 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  },
  [RmaStatus.QC_PASSED]: {
    label: 'Đạt kiểm định',
    cls: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  [RmaStatus.QC_FAILED]: {
    label: 'Không đạt kiểm định',
    cls: 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300',
  },
  [RmaStatus.EXCHANGE_SHIPPED]: {
    label: 'Đã gửi hàng đổi',
    cls: 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  [RmaStatus.REFUND_PROCESSING]: {
    label: 'Đang hoàn tiền',
    cls: 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  },
  [RmaStatus.RMA_COMPLETED]: {
    label: 'Hoàn tất đổi trả',
    cls: 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-semibold',
  },
  [RmaStatus.RMA_REJECTED]: {
    label: 'Đã từ chối',
    cls: 'border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-300 font-semibold',
  },
};

export function formatCancelReasonVi(reason: string | null | undefined): string {
  if (!reason) return '';
  const trimmed = reason.trim();
  const normalized = trimmed.toUpperCase();
  const map: Record<string, string> = {
    LATE_PAYMENT_AUTO_REFUND:
      'Tự hủy & hoàn tiền do thanh toán quá hạn 15 phút',
    LATE_PAYMENT_NEEDS_REFUND:
      'Thanh toán sau khi hết hạn 15 phút (cần hoàn tiền)',
    PAYMENT_EXPIRED: 'Hết thời hạn thanh toán 15 phút',
    RESERVATION_EXPIRED: 'Hết thời gian giữ hàng 15 phút',
    CUSTOMER_CANCELLED: 'Khách hàng chủ động hủy đơn',
    ADMIN_CANCELLED: 'Quản trị viên hủy đơn',
    OUT_OF_STOCK: 'Hết tồn kho khả dụng',
    QA_VERIFICATION_STOCK_RELEASE: 'Nhả tồn giữ đồ kiểm thử',
    'QA VERIFICATION STOCK RELEASE': 'Nhả tồn giữ đồ kiểm thử',
  };
  if (map[normalized]) return map[normalized]!;
  if (/qa[\s_]+verification[\s_]+stock[\s_]+release/i.test(trimmed)) {
    return 'Nhả tồn giữ đồ kiểm thử';
  }
  if (/^[A-Z0-9_]+$/.test(trimmed)) {
    return 'Đã hủy đơn hàng';
  }
  return trimmed;
}

const FRIENDLY_ORDER_WAREHOUSE_LABELS_VI: Record<string, string> = {
  CENTRAL_WH: 'Kho Tổng Miền Bắc',
  HN_ATELIER: 'Cửa hàng Tràng Tiền Hà Nội',
  HCM_SHOWROOM: 'Cửa hàng Thảo Điền TP.HCM',
};

export function formatWarehouseLabel(
  code: string | null | undefined,
  warehouses?: ReadonlyArray<{ code: string; name?: string | null }>,
): string {
  const trimmed = code?.trim() || '';
  if (!trimmed) return 'Kho Tổng Miền Bắc';
  const upper = trimmed.toUpperCase();
  const found = warehouses?.find((w) => w.code.trim().toUpperCase() === upper);
  const candidate = found?.name?.trim() || '';
  if (candidate && !/^[A-Z0-9_]+$/.test(candidate)) {
    return candidate;
  }
  return FRIENDLY_ORDER_WAREHOUSE_LABELS_VI[upper] ?? (candidate || 'Kho xuất hàng');
}

export function formatWarrantyPolicyVi(
  policy: WarrantyPolicy | string | null | undefined,
): string {
  return policy === WarrantyPolicy.WARRANTY_365D
    ? 'Bảo hành 365 ngày'
    : 'Không áp dụng bảo hành';
}

export function formatExchangePolicyVi(
  policy: ExchangePolicy | string | null | undefined,
): string {
  if (policy === ExchangePolicy.NON_EXCHANGEABLE_HYGIENE) {
    return '⛔ Không đổi trả (Đồ lót / Vớ / Nước hoa)';
  }
  if (policy === ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY) {
    return 'Đổi cỡ cùng mẫu 14 ngày (Hàng giảm ≥20%)';
  }
  return 'Đổi cỡ / mẫu trong 14 ngày';
}

export function formatLoyaltyTierVi(tier: string | null | undefined): string {
  const upper = (tier ?? '').trim().toUpperCase();
  switch (upper) {
    case 'DIAMOND':
      return 'Hạng Kim Cương';
    case 'PLATINUM':
      return 'Hạng Bạch Kim';
    case 'GOLD':
      return 'Hạng Vàng';
    case 'SILVER':
      return 'Hạng Bạc';
    case 'SLEEPING':
      return 'Tạm nghỉ mua';
    default:
      return 'Thành viên';
  }
}

export function resolveOrderGarmentThumbUrl(
  params: {
    skuId?: string | null;
    skuCode?: string | null;
    fallbackImageUrl?: string | null;
  },
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta> | null,
): string | null {
  if (skuLookupMap) {
    const meta = formatHumanSkuDisplay(
      params.skuId,
      skuLookupMap,
      params.skuCode,
    );
    if (meta.thumbnailUrl) return meta.thumbnailUrl;
  }
  if (params.fallbackImageUrl?.trim()) {
    return normalizeAdminMediaUrl(params.fallbackImageUrl.trim()) || null;
  }
  return null;
}

export const RMA_TYPE_LABELS: Record<RmaType, string> = {
  [RmaType.SIZE_EXCHANGE]: 'Đổi cỡ',
  [RmaType.COLOR_EXCHANGE]: 'Đổi màu',
  [RmaType.RETURN_REFUND]: 'Trả hàng & Hoàn tiền',
  [RmaType.WARRANTY_REPAIR]: 'Bảo hành sửa chữa 365 ngày',
};

export type OmsOrderPipelineStageId =
  | 'STAGE_1_CONFIRM'
  | 'STAGE_2_PACK'
  | 'STAGE_3_AWB_O2O'
  | 'STAGE_4_IN_TRANSIT'
  | 'STAGE_5_DELIVERED_TAX';

export type OmsPipelineStepId =
  | OmsOrderPipelineStageId
  | 'STAGE_6_RMA_WARRANTY';

export const OMS_PIPELINE_STAGE_META: ReadonlyArray<{
  id: OmsPipelineStepId;
  stepNo: string;
  label: string;
  shortDesc: string;
}> = [
  {
    id: 'STAGE_1_CONFIRM',
    stepNo: '①',
    label: 'Chờ xác nhận TT / COD',
    shortDesc: 'Xác nhận đơn COD, kiểm tra chuyển khoản hoặc hoàn tiền trễ',
  },
  {
    id: 'STAGE_2_PACK',
    stepNo: '②',
    label: 'Soạn hàng & Đóng gói',
    shortDesc: 'In phiếu soạn hàng & đóng gói (ảnh bắt buộc với đơn Hộp quà)',
  },
  {
    id: 'STAGE_3_AWB_O2O',
    stepNo: '③',
    label: 'Xuất kho & Vận đơn',
    shortDesc: 'Tách kiện đa kho, tạo mã vận đơn hoặc bàn giao tại cửa hàng',
  },
  {
    id: 'STAGE_4_IN_TRANSIT',
    stepNo: '④',
    label: 'Đang giao hàng',
    shortDesc: 'Đã xuất kho bàn giao hãng vận chuyển đang trên đường giao khách',
  },
  {
    id: 'STAGE_5_DELIVERED_TAX',
    stepNo: '⑤',
    label: 'Đã giao · COD & Hóa đơn',
    shortDesc: 'Hoàn tất đơn, đối soát thu hộ COD & phát hành hóa đơn VAT',
  },
  {
    id: 'STAGE_6_RMA_WARRANTY',
    stepNo: '⑥',
    label: 'Đổi trả & Bảo hành',
    shortDesc: 'Xử lý đổi cỡ, đổi màu, hoàn tiền 14 ngày & bảo hành 365 ngày',
  },
];

export function classifyOrderOmsStage(
  order: OrderDTO,
): OmsOrderPipelineStageId | null {
  if (
    order.status === OrderStatus.CANCELLED ||
    order.status === OrderStatus.FAILED_OUT_OF_STOCK
  ) {
    return null;
  }
  if (
    order.status === OrderStatus.PENDING_RESERVATION ||
    order.status === OrderStatus.AWAITING_PAYMENT ||
    order.status === OrderStatus.LATE_PAYMENT_NEEDS_REFUND
  ) {
    return 'STAGE_1_CONFIRM';
  }
  if (order.status === OrderStatus.SHIPPED) {
    return 'STAGE_4_IN_TRANSIT';
  }
  if (
    order.status === OrderStatus.DELIVERED ||
    order.status === OrderStatus.COMPLETED
  ) {
    return 'STAGE_5_DELIVERED_TAX';
  }
  const shipments = getOrderShipments(order);
  if (
    order.status === OrderStatus.CONFIRMED &&
    order.paymentMethod === PaymentMethod.COD &&
    !order.codConfirmedAt &&
    shipments.length === 0
  ) {
    return 'STAGE_1_CONFIRM';
  }
  if (
    order.status === OrderStatus.PACKING ||
    shipments.length > 0 ||
    order.shippingMethod === ShippingMethod.PICKUP
  ) {
    return 'STAGE_3_AWB_O2O';
  }
  return 'STAGE_2_PACK';
}

export function isGiftBoxPhotoRequired(order: OrderDTO | null | undefined): boolean {
  if (!order) return false;
  return Number(order.packagingPriceVnd ?? 0) > 0;
}

export function getDistinctAssignedWarehouses(
  order: OrderDTO | null | undefined,
): string[] {
  if (!order) return [];
  const codes = new Set<string>();
  for (const item of order.items ?? []) {
    const activeQty = Math.max(0, item.qty - (item.cancelledQty ?? 0));
    const code = item.assignedWarehouseCode?.trim();
    if (activeQty > 0 && code) {
      codes.add(code);
    }
  }
  return Array.from(codes);
}

export function resolveRmaFourStepProgress(rma: RmaRequestDTO): {
  currentStep: 1 | 2 | 3 | 4;
  rejected: boolean;
  steps: readonly [string, string, string, string];
} {
  const isWarranty = rma.type === RmaType.WARRANTY_REPAIR;
  const steps: readonly [string, string, string, string] = isWarranty
    ? [
        '1. Tiếp nhận BH',
        '2. Gửi về xưởng',
        '3. Sửa chữa / QC',
        '4. Trả khách hoàn tất',
      ]
    : [
        '1. Tiếp nhận',
        '2. Duyệt & Vận đơn hoàn',
        '3. Kiểm định QC',
        '4. Hoàn tiền / Đơn đổi',
      ];
  const rejected =
    rma.status === RmaStatus.RMA_REJECTED || rma.status === RmaStatus.QC_FAILED;
  if (rma.status === RmaStatus.RMA_REQUESTED) {
    return { currentStep: 1, rejected, steps };
  }
  if (
    rma.status === RmaStatus.RMA_APPROVED ||
    rma.status === RmaStatus.EXCHANGE_RESERVED ||
    rma.status === RmaStatus.INSTANT_2WAY_DISPATCHED ||
    rma.status === RmaStatus.RETURN_IN_TRANSIT
  ) {
    return { currentStep: 2, rejected, steps };
  }
  if (
    rma.status === RmaStatus.QC_INSPECTING ||
    rma.status === RmaStatus.QC_FAILED
  ) {
    return { currentStep: 3, rejected, steps };
  }
  return {
    currentStep: rma.status === RmaStatus.RMA_REJECTED ? 2 : 4,
    rejected,
    steps,
  };
}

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
  options?: {
    maskCustomerPii?: boolean;
    roles?: readonly Role[];
  },
): string {
  const shipments = getOrderShipments(order);
  const primaryShipment = shipments[0] ?? null;
  const refCode = primaryShipment?.trackingCode || order.orderCode;
  const addr = order.shippingAddress;
  const rawFullAddr = [
    addr?.streetLine,
    addr?.wardName,
    addr?.districtName,
    addr?.provinceName,
  ]
    .filter(Boolean)
    .join(', ');
  const shouldMaskPii =
    options?.maskCustomerPii ??
    (options?.roles ? shouldMaskOrderStaffCustomerPii(options.roles) : false);
  const displayPhone = shouldMaskPii
    ? maskPhoneForOrderStaff(addr?.phone)
    : addr?.phone || '—';
  const fullAddr = shouldMaskPii
    ? maskStreetAddressForOrderStaff(rawFullAddr)
    : rawFullAddr;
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
        <td style="padding:8px;border-bottom:1px solid #E5E5E3;text-align:center;">${idx + 1}</td>
        <td style="padding:8px;border-bottom:1px solid #E5E5E3;">
          <strong>${escapeHtml(item.productName)}</strong><br/>
          <span style="font-size:11px;color:#666660;">SKU: ${escapeHtml(item.skuCode)} · ${escapeHtml(cleanOrderColorName(item.colorName))} · Size ${escapeHtml(item.sizeCode)}${item.assignedWarehouseCode ? ` · ${escapeHtml(formatWarehouseLabel(item.assignedWarehouseCode))}` : ''}</span>
        </td>
        <td style="padding:8px;border-bottom:1px solid #E5E5E3;text-align:center;font-family:monospace;">${item.qty}${item.cancelledQty ? ` (-${item.cancelledQty})` : ''}</td>
        <td style="padding:8px;border-bottom:1px solid #E5E5E3;text-align:right;font-family:monospace;">${FORMAT_VND(item.unitPriceVnd)}</td>
        <td style="padding:8px;border-bottom:1px solid #E5E5E3;text-align:right;font-family:monospace;">${FORMAT_VND(item.netRefundableUnitVnd * Math.max(0, item.qty - (item.cancelledQty ?? 0)))}</td>
      </tr>`,
    )
    .join('');

  const qrBlock = qrDataUrl
    ? `<div style="text-align:center;margin-top:8px;"><img src="${escapeHtml(qrDataUrl)}" alt="ISO/IEC 18004 QR ${escapeHtml(refCode)}" width="96" height="96" style="border:1px solid #E5E5E3;padding:4px;background:#fff;" /></div>`
    : '';

  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <title>Phiếu giao hàng & Hóa đơn - ${escapeHtml(order.orderCode)}</title>
  <style>
    body { font-family: "Be Vietnam Pro", Arial, sans-serif; color: #111111; margin: 0; padding: 28px; background: #fff; }
    .sheet { max-width: 780px; margin: 0 auto; border: 1px solid #D4D4D0; padding: 28px; }
    .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #111111; padding-bottom: 16px; }
    .brand h1 { margin: 0; font-size: 22px; letter-spacing: 0.14em; }
    .brand p { margin: 4px 0 0; font-size: 11px; color: #666660; }
    .doc-title { text-align: right; }
    .doc-title h2 { margin: 0; font-size: 16px; letter-spacing: 0.08em; }
    .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-top: 18px; font-size: 12px; }
    .box { background: #F6F6F5; border: 1px solid #E5E5E3; padding: 12px; border-radius: 8px; }
    table { width: 100%; border-collapse: collapse; margin-top: 18px; font-size: 12px; }
    th { background: #F6F6F5; color: #666660; text-align: left; padding: 8px; font-size: 10px; text-transform: uppercase; letter-spacing: 0.1em; }
    .totals { margin-top: 16px; margin-left: auto; width: 320px; font-size: 12px; }
    .totals div { display: flex; justify-content: space-between; padding: 4px 0; }
    .totals .grand { border-top: 2px solid #111111; margin-top: 6px; padding-top: 8px; font-size: 15px; font-weight: 700; }
    .sigs { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-top: 36px; text-align: center; font-size: 12px; }
    .sig-space { height: 64px; }
    @media print { body { padding: 0; } .sheet { border: none; } }
  </style>
</head>
<body>
  <div class="sheet">
    <div class="header">
      <div class="brand">
        <h1>TRYVIBE FASHION STORE</h1>
        <p>Flagship Hà Nội: 28 Tràng Tiền, Hoàn Kiếm · Showroom TP.HCM: 112 Đồng Khởi, Q.1</p>
        <p>Hotline: 1900 6868 · support@tryvibefashion.vn</p>
      </div>
      <div class="doc-title">
        <h2>PHIẾU GIAO HÀNG KIÊM HÓA ĐƠN</h2>
        <p style="margin:4px 0 0;font-family:monospace;font-size:13px;"><strong>${escapeHtml(order.orderCode)}</strong></p>
        <p style="margin:2px 0 0;font-size:11px;color:#666660;">Ngày đặt: ${escapeHtml(formatDateTime(order.createdAt))}</p>
        ${qrBlock}
      </div>
    </div>
    <div class="meta">
      <div class="box">
        <div style="font-size:10px;text-transform:uppercase;color:#666660;letter-spacing:0.12em;">Thông tin người nhận</div>
        <p style="margin:6px 0 2px;"><strong>${escapeHtml(addr?.recipientName || 'Khách hàng TryVibe')}</strong></p>
        <p style="margin:2px 0;">SĐT: ${escapeHtml(displayPhone)}</p>
        <p style="margin:2px 0;">Địa chỉ: ${escapeHtml(fullAddr || '—')}</p>
        ${order.customerEmail ? `<p style="margin:2px 0;">Email: ${escapeHtml(order.customerEmail)}</p>` : ''}
        ${order.giftNote ? `<p style="margin:6px 0 0;font-style:italic;">Lời chúc quà tặng: "${escapeHtml(order.giftNote)}"</p>` : ''}
      </div>
      <div class="box">
        <div style="font-size:10px;text-transform:uppercase;color:#666660;letter-spacing:0.12em;">Vận chuyển &amp; Thanh toán</div>
        <p style="margin:6px 0 2px;">Kênh: <strong>${escapeHtml(ORDER_CHANNEL_LABELS[order.orderChannel ?? OrderChannel.STOREFRONT] ?? 'Website')}</strong> · VC: <strong>${escapeHtml(SHIPPING_METHOD_LABELS[order.shippingMethod] ?? 'Giao hàng tiêu chuẩn')}</strong></p>
        <p style="margin:2px 0;">Mã vận đơn: <strong style="font-family:monospace;">${escapeHtml(refCode)}</strong>${shipments.length > 1 ? ` (+${shipments.length - 1} kiện tách kho)` : ''}</p>
        <p style="margin:2px 0;">Kho xuất: <strong>${escapeHtml(shipments.length > 0 ? shipments.map((s) => formatWarehouseLabel(s.warehouseCode)).join(', ') : formatWarehouseLabel(order.items[0]?.assignedWarehouseCode))}</strong></p>
        <p style="margin:2px 0;">Thanh toán: <strong>${escapeHtml(PAYMENT_METHOD_LABELS[order.paymentMethod] ?? 'Thanh toán điện tử')}</strong></p>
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
