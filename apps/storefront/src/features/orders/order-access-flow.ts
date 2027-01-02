import {
  OrderStatus,
  PaymentMethod,
  RmaExchangeMode,
  RmaReasonCode,
  RmaStatus,
  RmaType,
  ShippingMethod,
  ShipmentStatus,
  type OrderDTO,
  type RmaRequestDTO,
} from '@atelier/contracts';
import type { ApiFetchResult } from '@/lib/api-client';
import { normalizeMediaUrl } from '@/lib/media-url';

export type OrderAccessViewMode =
  | 'OWNER_AUTHENTICATED'
  | 'EMAIL_VERIFIED'
  | 'INLINE_LOOKUP'
  | 'INLINE_VERIFY_REQUIRED'
  | 'ORDER_NOT_FOUND';

export interface OrderAccessFlowResult {
  mode: OrderAccessViewMode;
  order: OrderDTO | null;
  rmas: RmaRequestDTO[];
  messageVi: string | null;
  tokenExpiredOrInvalid: boolean;
}

const EXISTENCE_PROBE_TOKEN = '0.00000000000000000000000000000000';

export function buildOrderNotFoundMessageVi(orderCode: string): string {
  return `Không tìm thấy đơn hàng #${orderCode} trên hệ thống (có thể mã đơn chưa chính xác hoặc thuộc email kiểm thử kỹ thuật đã được dọn dẹp).`;
}

export function buildEmailOrderLoginReturnPath(
  orderCode: string,
  action?: string | null,
  section?: string | null,
): string {
  const base = `/don-hang/${encodeURIComponent(orderCode)}`;
  const qs = new URLSearchParams();
  if (action && action.trim()) qs.set('action', action.trim());
  if (section && section.trim()) qs.set('section', section.trim());
  const queryStr = qs.toString();
  return queryStr ? `${base}?${queryStr}` : base;
}

function toSafeInt(val: unknown, fallback = 0): number {
  return typeof val === 'number' && Number.isFinite(val)
    ? Math.max(0, Math.round(val))
    : fallback;
}

function toSafeStr(val: unknown, fallback = ''): string {
  return typeof val === 'string' && val.trim() ? val.trim() : fallback;
}

export function adaptLookupPayloadToOrderView(
  rawInput: unknown,
): { order: OrderDTO; rmas: RmaRequestDTO[] } {
  const raw = (rawInput ?? {}) as Record<string, unknown>;
  const orderCode = toSafeStr(raw.orderCode, 'UNKNOWN');
  const createdAt = toSafeStr(raw.createdAt, new Date().toISOString());
  const updatedAt = toSafeStr(raw.updatedAt, createdAt);

  const rawAddr =
    raw.shippingAddress && typeof raw.shippingAddress === 'object'
      ? (raw.shippingAddress as Record<string, unknown>)
      : null;

  const shippingAddress = {
    recipientName: toSafeStr(
      rawAddr?.recipientName ?? raw.maskedRecipientName,
      'Khách hàng TryVibe',
    ),
    phone: toSafeStr(rawAddr?.phone ?? raw.maskedPhone, '***'),
    streetLine: toSafeStr(
      rawAddr?.streetLine ?? raw.maskedAddress,
      'Địa chỉ giao nhận đã che bảo mật',
    ),
    wardName: toSafeStr(rawAddr?.wardName, ''),
    districtName: toSafeStr(rawAddr?.districtName, ''),
    provinceName: toSafeStr(rawAddr?.provinceName, ''),
  };

  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: OrderDTO['items'] = rawItems.map((entry, idx) => {
    const it = (entry ?? {}) as Record<string, unknown>;
    const qty = Math.max(1, toSafeInt(it.qty, 1));
    const unitPriceVnd = toSafeInt(it.unitPriceVnd, 0);
    const allocatedDiscountVnd = toSafeInt(it.allocatedDiscountVnd, 0);
    const netRefundableUnitVnd = toSafeInt(
      it.netRefundableUnitVnd,
      Math.max(0, unitPriceVnd - Math.round(allocatedDiscountVnd / qty)),
    );
    return {
      id: toSafeStr(it.id ?? it.orderItemId, `lookup-item-${idx + 1}`),
      orderId: toSafeStr(it.orderId ?? raw.id, `lookup-order-${orderCode}`),
      productId: toSafeStr(it.productId, `lookup-prod-${idx + 1}`),
      variantId: toSafeStr(it.variantId, `lookup-var-${idx + 1}`),
      skuId: toSafeStr(it.skuId, `lookup-sku-${idx + 1}`),
      skuCode: toSafeStr(it.skuCode, `TV-SKU-${idx + 1}`),
      productName: toSafeStr(it.productName, 'Sản phẩm TryVibe'),
      colorName: toSafeStr(it.colorName, 'Tiêu chuẩn'),
      sizeCode: toSafeStr(it.sizeCode, 'FREESIZE') as OrderDTO['items'][number]['sizeCode'],
      imageUrl: normalizeMediaUrl(
        typeof it.imageUrl === 'string' ? it.imageUrl : null,
      ),
      qty,
      cancelledQty: toSafeInt(it.cancelledQty, 0),
      unitPriceVnd,
      allocatedDiscountVnd,
      netRefundableUnitVnd,
      isReturnable:
        typeof it.isReturnable === 'boolean' ? it.isReturnable : true,
      ...(typeof it.productSlug === 'string' && it.productSlug.trim()
        ? { productSlug: it.productSlug.trim() }
        : {}),
    } as OrderDTO['items'][number];
  });

  const rawShipments = Array.isArray(raw.shipments) ? raw.shipments : [];
  const shipments: NonNullable<OrderDTO['shipments']> = rawShipments.map(
    (entry, sIdx) => {
      const sh = (entry ?? {}) as Record<string, unknown>;
      const shItems = Array.isArray(sh.items) ? sh.items : [];
      return {
        id: toSafeStr(sh.id, `ship-${sIdx + 1}`),
        orderId: toSafeStr(sh.orderId ?? raw.id, `lookup-order-${orderCode}`),
        warehouseCode: toSafeStr(
          sh.warehouseCode ?? sh.warehouseLabel,
          'WH-HCM-01',
        ),
        carrier: toSafeStr(sh.carrier, 'GHN'),
        trackingCode: toSafeStr(sh.trackingCode, 'ĐANG CẬP NHẬT'),
        status: toSafeStr(
          sh.status,
          ShipmentStatus.READY_TO_PICK,
        ) as ShipmentStatus,
        packPhotoUrl: normalizeMediaUrl(
          typeof sh.packPhotoUrl === 'string' ? sh.packPhotoUrl : null,
        ),
        codCollectVnd: toSafeInt(sh.codCollectVnd, 0),
        items: shItems.map((ci, cIdx) => {
          const c = (ci ?? {}) as Record<string, unknown>;
          return {
            id: toSafeStr(c.id, `ship-${sIdx + 1}-item-${cIdx + 1}`),
            shipmentId: toSafeStr(sh.id, `ship-${sIdx + 1}`),
            orderItemId: toSafeStr(c.orderItemId, ''),
            skuId: toSafeStr(c.skuId, ''),
            skuCode: typeof c.skuCode === 'string' ? c.skuCode : undefined,
            productName:
              typeof c.productName === 'string' ? c.productName : undefined,
            colorName:
              typeof c.colorName === 'string' ? c.colorName : undefined,
            sizeCode: typeof c.sizeCode === 'string' ? c.sizeCode : undefined,
            qty: Math.max(1, toSafeInt(c.qty, 1)),
          };
        }),
        trackingEvents: Array.isArray(sh.trackingEvents)
          ? (sh.trackingEvents as NonNullable<
              OrderDTO['shipments']
            >[number]['trackingEvents'])
          : [],
        updatedAt: toSafeStr(sh.updatedAt, updatedAt),
      };
    },
  );

  const subtotalVnd = toSafeInt(raw.subtotalVnd, 0);
  const shippingFeeVnd = toSafeInt(raw.shippingFeeVnd, 0);
  const discountTotal = toSafeInt(
    raw.discountTotalVnd ?? raw.discountVnd,
    toSafeInt(raw.comboDiscountVnd, 0) + toSafeInt(raw.voucherDiscountVnd, 0),
  );
  const comboDiscountVnd = toSafeInt(raw.comboDiscountVnd, 0);
  const voucherDiscountVnd =
    toSafeInt(raw.voucherDiscountVnd, 0) ||
    Math.max(0, discountTotal - comboDiscountVnd);
  const totalAmountVnd = toSafeInt(
    raw.totalAmountVnd ?? raw.grandTotalVnd ?? raw.totalVnd,
    Math.max(0, subtotalVnd - discountTotal + shippingFeeVnd),
  );

  const order: OrderDTO = {
    id: toSafeStr(raw.id, `lookup-order-${orderCode}`),
    orderCode,
    userId: typeof raw.userId === 'string' ? raw.userId : null,
    guestSessionId:
      typeof raw.guestSessionId === 'string' ? raw.guestSessionId : null,
    customerEmail: toSafeStr(
      raw.customerEmail ?? raw.maskedEmail,
      '',
    ) || null,
    ...(typeof raw.orderChannel === 'string'
      ? { orderChannel: raw.orderChannel as OrderDTO['orderChannel'] }
      : {}),
    parentOrderCode:
      typeof raw.parentOrderCode === 'string' ? raw.parentOrderCode : null,
    replacementOrderCode:
      typeof raw.replacementOrderCode === 'string'
        ? raw.replacementOrderCode
        : null,
    status: toSafeStr(raw.status, OrderStatus.CONFIRMED) as OrderStatus,
    paymentMethod: toSafeStr(
      raw.paymentMethod,
      PaymentMethod.COD,
    ) as PaymentMethod,
    shippingMethod: toSafeStr(
      raw.shippingMethod,
      ShippingMethod.GHN,
    ) as ShippingMethod,
    shippingAddress,
    deliveryDate:
      typeof raw.deliveryDate === 'string' ? raw.deliveryDate : null,
    deliverySlot:
      typeof raw.deliverySlot === 'string' ? raw.deliverySlot : null,
    packagingOptionId: null,
    packagingPriceVnd: toSafeInt(raw.packagingPriceVnd, 0),
    giftNote: typeof raw.giftNote === 'string' ? raw.giftNote : null,
    voucherCode:
      typeof raw.voucherCode === 'string'
        ? raw.voucherCode
        : voucherDiscountVnd > 0
          ? 'ƯU ĐÃI ĐƠN HÀNG'
          : null,
    subtotalVnd,
    comboDiscountVnd,
    voucherDiscountVnd,
    ...(typeof raw.loyaltyDiscountVnd === 'number'
      ? { loyaltyDiscountVnd: toSafeInt(raw.loyaltyDiscountVnd, 0) }
      : {}),
    ...(typeof raw.shippingDiscountVnd === 'number'
      ? { shippingDiscountVnd: toSafeInt(raw.shippingDiscountVnd, 0) }
      : {}),
    shippingFeeVnd,
    totalAmountVnd,
    reservationId: null,
    reservationExpiresAt: null,
    paidAt: typeof raw.paidAt === 'string' ? raw.paidAt : null,
    deliveredAt: typeof raw.deliveredAt === 'string' ? raw.deliveredAt : null,
    completedAt: typeof raw.completedAt === 'string' ? raw.completedAt : null,
    cancelledAt: typeof raw.cancelledAt === 'string' ? raw.cancelledAt : null,
    cancelReason:
      typeof raw.cancelReason === 'string' ? raw.cancelReason : null,
    vatInvoiceRequested: Boolean(raw.vatInvoiceRequested),
    items,
    shipment: shipments[0] ?? null,
    shipments,
    createdAt,
    updatedAt,
  };

  const rawRmas = Array.isArray(raw.rmas) ? raw.rmas : [];
  const rmas: RmaRequestDTO[] = rawRmas.map((entry, rIdx) => {
    const r = (entry ?? {}) as Record<string, unknown>;
    return {
      id: toSafeStr(r.id, `lookup-rma-${rIdx + 1}`),
      rmaCode: toSafeStr(r.rmaCode, `RMA-${rIdx + 1}`),
      orderId: order.id,
      orderCode: order.orderCode,
      orderItemId: toSafeStr(r.orderItemId, items[0]?.id ?? 'lookup-item-1'),
      userId: null,
      productId: toSafeStr(r.productId, items[0]?.productId ?? 'lookup-prod-1'),
      skuId: toSafeStr(r.skuId, items[0]?.skuId ?? 'lookup-sku-1'),
      targetSkuId: typeof r.targetSkuId === 'string' ? r.targetSkuId : null,
      qty: Math.max(1, toSafeInt(r.qty, 1)),
      type: toSafeStr(
        r.type ?? r.rmaType,
        RmaType.SIZE_EXCHANGE,
      ) as RmaType,
      exchangeMode: toSafeStr(
        r.exchangeMode,
        RmaExchangeMode.STANDARD_QC,
      ) as RmaExchangeMode,
      reasonCode: toSafeStr(
        r.reasonCode,
        RmaReasonCode.SAI_KICH_CO_CHAT,
      ) as RmaReasonCode,
      status: toSafeStr(r.status, RmaStatus.RMA_REQUESTED) as RmaStatus,
      customerNote: typeof r.customerNote === 'string' ? r.customerNote : '',
      evidencePhotoUrls: Array.isArray(r.evidencePhotoUrls)
        ? r.evidencePhotoUrls.filter((u): u is string => typeof u === 'string')
        : [],
      returnTrackingNumber:
        toSafeStr(r.returnTrackingNumber ?? r.returnTrackingCode, '') || null,
      returnCarrierCode:
        typeof r.returnCarrierCode === 'string' ? r.returnCarrierCode : null,
      exchangeReservationId: null,
      refundAmountVnd:
        typeof r.refundAmountVnd === 'number'
          ? toSafeInt(r.refundAmountVnd, 0)
          : null,
      refundTransactionId: null,
      replacementOrderCode:
        typeof r.replacementOrderCode === 'string'
          ? r.replacementOrderCode
          : null,
      supplierBatchCode: null,
      createdAt: toSafeStr(r.createdAt, createdAt),
      updatedAt: toSafeStr(r.updatedAt, updatedAt),
    };
  });

  return { order, rmas };
}

export async function resolveOrderDetailViewFlow(params: {
  orderCode: string;
  emailAccessToken?: string | null;
  hasAccessToken: boolean;
  fetchOwnerOrder: (code: string) => Promise<ApiFetchResult<OrderDTO>>;
  fetchOwnerRmas: (code: string) => Promise<ApiFetchResult<RmaRequestDTO[]>>;
  fetchEmailOrder: (
    code: string,
    token: string,
  ) => Promise<ApiFetchResult<unknown>>;
}): Promise<OrderAccessFlowResult> {
  const cleanCode = params.orderCode.trim();
  const cleanToken = params.emailAccessToken?.trim() || '';

  // Branch A: Logged-in account owner
  if (params.hasAccessToken) {
    const ownerRes = await params.fetchOwnerOrder(cleanCode);
    if (ownerRes.ok && ownerRes.data) {
      const rmaRes = await params.fetchOwnerRmas(cleanCode);
      return {
        mode: 'OWNER_AUTHENTICATED',
        order: ownerRes.data,
        rmas: rmaRes.ok && Array.isArray(rmaRes.data) ? rmaRes.data : [],
        messageVi: null,
        tokenExpiredOrInvalid: false,
      };
    }
    if (ownerRes.status === 404) {
      return {
        mode: 'ORDER_NOT_FOUND',
        order: null,
        rmas: [],
        messageVi: buildOrderNotFoundMessageVi(cleanCode),
        tokenExpiredOrInvalid: false,
      };
    }
    // If logged into a different account (401/403) and no email token, prompt inline verify
    if (!cleanToken && (ownerRes.status === 401 || ownerRes.status === 403)) {
      return {
        mode: 'INLINE_VERIFY_REQUIRED',
        order: null,
        rmas: [],
        messageVi: null,
        tokenExpiredOrInvalid: false,
      };
    }
  }

  // Branch B / C / D: Unauthenticated mobile/Gmail click or cross-account email token
  const probeToken = cleanToken || EXISTENCE_PROBE_TOKEN;
  const emailRes = await params.fetchEmailOrder(cleanCode, probeToken);

  if (emailRes.ok && emailRes.data && cleanToken) {
    const adapted = adaptLookupPayloadToOrderView(emailRes.data);
    return {
      mode: 'EMAIL_VERIFIED',
      order: adapted.order,
      rmas: adapted.rmas,
      messageVi: null,
      tokenExpiredOrInvalid: false,
    };
  }

  if (emailRes.status === 404) {
    return {
      mode: 'ORDER_NOT_FOUND',
      order: null,
      rmas: [],
      messageVi: buildOrderNotFoundMessageVi(cleanCode),
      tokenExpiredOrInvalid: false,
    };
  }

  return {
    mode: 'INLINE_VERIFY_REQUIRED',
    order: null,
    rmas: [],
    messageVi: cleanToken
      ? emailRes.error?.message ||
        'Liên kết xem nhanh đơn hàng từ email đã hết hạn hoặc không hợp lệ. Vui lòng xác nhận Số điện thoại hoặc Email đặt hàng để xem chi tiết.'
      : null,
    tokenExpiredOrInvalid: Boolean(cleanToken),
  };
}
