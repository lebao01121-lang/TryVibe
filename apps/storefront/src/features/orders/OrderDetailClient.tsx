'use client';

import Link from 'next/link';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import type { Socket } from 'socket.io-client';
import {
  ExchangePolicy,
  FitFeedback,
  OrderStatus,
  PaymentMethod,
  RMA_CUSTOMER_NOTE_MAX_LEN,
  RmaExchangeMode,
  RmaReasonCode,
  RmaStatus,
  RmaType,
  WarrantyPolicy,
  resolveYaMeItemPolicy,
  type CustomerBodyProfileDto,
  type OrderDTO,
  type ProductSpuDto,
  type RmaRequestDTO,
  type SePayOrderStatusDTO,
  type VerifiedReviewDto,
} from '@atelier/contracts';
import { useScrollLock } from '@atelier/motion-kit';
import { PaginationBar } from '@/components/PaginationBar';
import { GiftCardPreview } from '@/features/drawer-bag/GiftCardPreview';
import { usePagination } from '@/hooks/usePagination';
import {
  apiFetch,
  getStoredSession,
  subscribeSession,
} from '@/lib/api-client';
import { extractProductArray, FORMAT_VND } from '@/lib/catalog-data';
import { hasValidClientImageMagicBytes } from '@/lib/image-binary-guard';
import { normalizeMediaUrl, sanitizeSafeMediaUrl } from '@/lib/media-url';
import { createStorefrontSocket } from '@/lib/realtime';
import { executeOneClickReorder } from '@/lib/reorder-helper';
import {
  buildCreateRmaPayload,
  extractProductSkusForExchange,
  filterEligibleExchangeSkus,
  formatExchangePriceDiffVi,
  formatExchangeSkuOptionLabel,
  formatExchangeStockVi,
  isValidRmaUuid,
  pickDefaultTargetSkuId,
  requiresTargetSku,
  RMA_TYPE_LABELS_VI,
  type ExchangeSkuInput,
} from './rma-payload';
import {
  computeActiveOrderItemLineTotalVnd,
  computeActiveOrderItemQty,
  filterActiveReceiptFallbackItems,
  formatCarrierBadge,
  formatPaymentMethodVi,
  formatShipmentStatusVi,
  formatWarehouseLabel,
  getOrderTimelineIndex,
  getOrderTimelineStepDesc,
  ORDER_CHANNEL_LABELS_VI,
  ORDER_STATUS_LABELS_VI as ORDER_STATUS_LABELS,
  ORDER_TIMELINE_STEPS,
  sanitizeCustomerTrackingTextVi,
} from './shipment-helpers';
import {
  computeWarranty365Status,
  OrderTaxDocumentsSection,
} from './OrderTaxDocumentsSection';
import {
  adaptLookupPayloadToOrderView,
  buildEmailOrderLoginReturnPath,
  buildOrderNotFoundMessageVi,
  resolveOrderDetailViewFlow,
  type OrderAccessViewMode,
} from './order-access-flow';

export interface OrderDetailClientProps {
  orderCode: string;
  emailAccessToken?: string | null;
  initialAction?: string | null;
  initialSection?: string | null;
}

const RMA_STATUS_LABELS: Record<RmaStatus, string> = {
  [RmaStatus.RMA_REQUESTED]: 'Đã tiếp nhận yêu cầu',
  [RmaStatus.RMA_APPROVED]: 'Đã phê duyệt đổi/trả',
  [RmaStatus.RMA_REJECTED]: 'Từ chối yêu cầu',
  [RmaStatus.EXCHANGE_RESERVED]: 'Đã giữ sẵn size đổi',
  [RmaStatus.INSTANT_2WAY_DISPATCHED]: 'Đang giao đổi 2 chiều tại cửa',
  [RmaStatus.RETURN_IN_TRANSIT]: 'Hàng hoàn đang gửi về xưởng',
  [RmaStatus.QC_INSPECTING]: 'Xưởng đang kiểm định 3 tiêu chí QC',
  [RmaStatus.QC_PASSED]: 'Đạt chuẩn kiểm định QC',
  [RmaStatus.QC_FAILED]: 'Không đạt kiểm định QC',
  [RmaStatus.EXCHANGE_SHIPPED]: 'Đã giao mẫu đổi mới',
  [RmaStatus.REFUND_PROCESSING]: 'Đang xử lý hoàn tiền',
  [RmaStatus.RMA_COMPLETED]: 'Hoàn tất đổi / trả',
};

const RMA_REASON_OPTIONS: Array<{ value: RmaReasonCode; label: string }> = [
  { value: RmaReasonCode.SAI_KICH_CO_CHAT, label: 'Mặc hơi chật — Muốn đổi size lớn hơn' },
  { value: RmaReasonCode.SAI_KICH_CO_RONG, label: 'Mặc hơi rộng — Muốn đổi size nhỏ hơn' },
  { value: RmaReasonCode.SAI_MAU_MO_TA, label: 'Màu sắc thực tế khác kỳ vọng' },
  { value: RmaReasonCode.LOI_SAN_XUAT, label: 'Lỗi đường may / khuy / bề mặt vải' },
  { value: RmaReasonCode.KHAC, label: 'Lý do khác' },
];

const MAX_RMA_EVIDENCE_PHOTOS = 3;
const MAX_RMA_EVIDENCE_BYTES = 5 * 1024 * 1024;
const ALLOWED_RMA_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const CANCEL_REASON_OPTIONS = [
  'Đổi ý — Muốn chọn lại kích cỡ hoặc thiết kế khác',
  'Cập nhật lại địa chỉ nhận hàng hoặc thông tin liên hệ',
  'Muốn thay đổi phương thức thanh toán',
  'Không còn nhu cầu đặt hàng lúc này',
] as const;

interface UploadedRmaEvidence {
  url: string;
  objectKey?: string;
  fileName: string;
}

interface RmaEvidenceUploadResponse {
  url?: string;
  publicUrl?: string;
  processedUrl?: string;
  originalUrl?: string;
  objectKey?: string;
}

type OrderItemWithOptionalSlug = OrderDTO['items'][number] & {
  productSlug?: string | null;
};

type ProductDetailEnvelope = ProductSpuDto & {
  product?: ProductSpuDto | null;
};

function unwrapProductDetailResponse(
  raw: ProductDetailEnvelope | null | undefined,
): ProductSpuDto | null {
  if (!raw) return null;
  if (raw.product && Array.isArray(raw.product.variants)) {
    return raw.product;
  }
  if (Array.isArray(raw.variants)) {
    return raw;
  }
  return null;
}

async function fetchExchangeSkusForOrderItem(
  item: OrderItemWithOptionalSlug,
): Promise<{ ok: true; skus: ExchangeSkuInput[] } | { ok: false; error: string }> {
  let matchedProduct: ProductSpuDto | null = null;
  let hadNetworkError = false;

  const rawSlug =
    typeof item.productSlug === 'string' ? item.productSlug.trim() : '';

  if (rawSlug) {
    const slugRes = await apiFetch<ProductDetailEnvelope>(
      `/bff/v1/storefront/products/${encodeURIComponent(rawSlug)}`,
      { skipAuthRefresh: true, timeoutMs: 6000 },
    );
    if (slugRes.ok) {
      matchedProduct = unwrapProductDetailResponse(slugRes.data);
    } else if (slugRes.status === 0 || slugRes.status >= 500) {
      hadNetworkError = true;
    }
  }

  const findProductInList = (list: ProductSpuDto[]): ProductSpuDto | null =>
    list.find((prod) => prod.id === item.productId) ??
    list.find((prod) =>
      (prod.variants ?? []).some((variant) =>
        (variant.skus ?? []).some((sku) => sku.id === item.skuId),
      ),
    ) ??
    null;

  if (!matchedProduct && item.productName.trim()) {
    const searchRes = await apiFetch<unknown>(
      `/bff/v1/storefront/products?q=${encodeURIComponent(item.productName.trim())}&pageSize=24`,
      { skipAuthRefresh: true, timeoutMs: 6000 },
    );
    if (searchRes.ok && searchRes.data) {
      matchedProduct = findProductInList(extractProductArray(searchRes.data));
    } else if (searchRes.status === 0 || searchRes.status >= 500) {
      hadNetworkError = true;
    }
  }

  if (!matchedProduct) {
    const catalogRes = await apiFetch<unknown>(
      '/bff/v1/storefront/products?pageSize=200',
      { skipAuthRefresh: true, timeoutMs: 8000 },
    );
    if (catalogRes.ok && catalogRes.data) {
      matchedProduct = findProductInList(extractProductArray(catalogRes.data));
    } else if (catalogRes.status === 0 || catalogRes.status >= 500) {
      hadNetworkError = true;
    }
  }

  if (
    matchedProduct &&
    (!Array.isArray(matchedProduct.variants) ||
      matchedProduct.variants.length === 0) &&
    matchedProduct.slug
  ) {
    const detailRes = await apiFetch<ProductDetailEnvelope>(
      `/bff/v1/storefront/products/${encodeURIComponent(matchedProduct.slug)}`,
      { skipAuthRefresh: true, timeoutMs: 6000 },
    );
    if (detailRes.ok) {
      matchedProduct = unwrapProductDetailResponse(detailRes.data) ?? matchedProduct;
    }
  }

  if (!matchedProduct) {
    return {
      ok: false,
      error: hadNetworkError
        ? 'Không thể kết nối máy chủ để tải danh sách size / màu. Vui lòng thử tải lại.'
        : 'Không tìm thấy danh sách phiên bản (size / màu) đang mở bán cho thiết kế này. Bạn vẫn có thể chọn Trả & Hoàn tiền.',
    };
  }

  const allSkuIds = Array.from(
    new Set(
      (matchedProduct.variants ?? [])
        .flatMap((variant) => (variant.skus ?? []).map((sku) => sku.id))
        .filter(Boolean),
    ),
  );

  let availabilityBySkuId:
    | Record<string, { availableQty?: number | null; inStock?: boolean }>
    | undefined;

  if (allSkuIds.length > 0) {
    const availRes = await apiFetch<{
      items?: Record<string, { availableQty?: number | null; inStock?: boolean }>;
    }>('/bff/v1/storefront/inventory/batch-availability', {
      method: 'POST',
      skipAuthRefresh: true,
      timeoutMs: 4000,
      body: JSON.stringify({ skuIds: allSkuIds }),
    });
    if (availRes.ok && availRes.data?.items) {
      availabilityBySkuId = availRes.data.items;
    }
  }

  return {
    ok: true,
    skus: extractProductSkusForExchange(matchedProduct, availabilityBySkuId),
  };
}

function resolveOrderItemPolicy(item: OrderDTO['items'][number]) {
  const ext = item as OrderDTO['items'][number] & {
    warrantyPolicy?: WarrantyPolicy;
    exchangePolicy?: ExchangePolicy;
    categorySlug?: string | null;
  };
  const lineGross = Math.max(1, item.unitPriceVnd * Math.max(1, item.qty));
  const discountPct = Math.round((Math.max(0, item.allocatedDiscountVnd) / lineGross) * 100);
  const resolved = resolveYaMeItemPolicy(
    `${ext.categorySlug ?? ''} ${item.productName}`,
    discountPct,
  );
  return {
    warrantyPolicy: ext.warrantyPolicy ?? resolved.warrantyPolicy,
    exchangePolicy: ext.exchangePolicy ?? resolved.exchangePolicy,
  };
}

type DetailShipmentDto = NonNullable<OrderDTO['shipments']>[number];
type DetailOrderItemDto = OrderDTO['items'][number];

function OrderShipmentSubLists({
  shipment,
  orderItemById,
  orderItemBySkuId,
}: {
  shipment: DetailShipmentDto;
  orderItemById: ReadonlyMap<string, DetailOrderItemDto>;
  orderItemBySkuId: ReadonlyMap<string, DetailOrderItemDto>;
}) {
  const cartonItems = useMemo(
    () => (Array.isArray(shipment.items) ? shipment.items : []),
    [shipment.items],
  );
  const trackingEvents = useMemo(
    () => (Array.isArray(shipment.trackingEvents) ? shipment.trackingEvents : []),
    [shipment.trackingEvents],
  );
  const cartonItemsPagination = usePagination(cartonItems, {
    initialPageSize: 5,
    resetDeps: [shipment.id],
  });
  const trackingEventsPagination = usePagination(trackingEvents, {
    initialPageSize: 5,
    resetDeps: [shipment.id, trackingEvents.length],
  });

  return (
    <>
      {cartonItems.length > 0 ? (
        <div className="mt-3.5 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-3.5">
          <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[#666660]">
            Sản phẩm đóng trong kiện này ({cartonItems.length} dòng)
          </p>
          <ul className="mt-2 space-y-1.5 text-xs text-[#111111]">
            {cartonItemsPagination.pageItems.map((cItem) => {
              const matched =
                orderItemById.get(cItem.orderItemId) ??
                orderItemBySkuId.get(cItem.skuId);
              const displayName =
                cItem.productName ?? matched?.productName ?? cItem.skuCode ?? cItem.skuId;
              const displayColor = cItem.colorName ?? matched?.colorName;
              const displaySize = cItem.sizeCode ?? matched?.sizeCode;
              const displaySku = cItem.skuCode ?? matched?.skuCode;
              return (
                <li
                  key={cItem.id}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-2"
                >
                  <span
                    title={displayName}
                    className="min-w-0 max-w-full flex-1 truncate sm:max-w-[380px]"
                  >
                    <strong>{displayName}</strong>
                    {displayColor ? ` · ${displayColor}` : ''}
                    {displaySize ? ` · Size ${displaySize}` : ''}
                    {displaySku ? (
                      <code className="ml-1.5 font-mono text-[10px] text-[#666660]">
                        {displaySku}
                      </code>
                    ) : null}
                  </span>
                  <span className="whitespace-nowrap font-mono text-[11px] font-semibold tabular-nums text-[#111111]">
                    ×{cItem.qty}
                  </span>
                </li>
              );
            })}
          </ul>
          <PaginationBar
            page={cartonItemsPagination.page}
            totalPages={cartonItemsPagination.totalPages}
            totalItems={cartonItemsPagination.totalItems}
            pageSize={cartonItemsPagination.pageSize}
            pageSizeOptions={[5, 10, 20, 50]}
            itemLabel="sản phẩm kiện hàng"
            compact
            ariaLabel="Phân trang sản phẩm đóng trong kiện vận đơn"
            onPageChange={cartonItemsPagination.setPage}
            onPageSizeChange={cartonItemsPagination.setPageSize}
          />
        </div>
      ) : null}

      {trackingEvents.length > 0 ? (
        <div className="mt-4">
          <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[#666660]">
            Hành trình quét vận chuyển ({trackingEvents.length} mốc)
          </p>
          <ol className="mt-2.5 space-y-2.5 border-l-2 border-[#E5E5E3] pl-4">
            {trackingEventsPagination.pageItems.map((ev, evIdx) => {
              const globalEvIdx = trackingEventsPagination.startItem - 1 + evIdx;
              return (
                <li
                  key={ev.id ?? `${shipment.id}-ev-${globalEvIdx}`}
                  className="relative text-xs"
                >
                  <span
                    aria-hidden="true"
                    className={`absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full border-2 border-[#FFFFFF] ${
                      globalEvIdx === 0 ? 'bg-[#111111]' : 'bg-[#D4D4D0]'
                    }`}
                  />
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="font-medium text-[#111111]">
                      {sanitizeCustomerTrackingTextVi(ev.description) ||
                        formatShipmentStatusVi(String(ev.status))}
                    </p>
                    <span className="whitespace-nowrap font-mono text-[10px] tabular-nums text-[#666660]">
                      {new Date(ev.occurredAt).toLocaleString('vi-VN')}
                    </span>
                  </div>
                  {ev.location ? (
                    <p className="mt-0.5 text-[11px] text-[#666660]">
                      Vị trí: {sanitizeCustomerTrackingTextVi(ev.location)}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ol>
          <PaginationBar
            page={trackingEventsPagination.page}
            totalPages={trackingEventsPagination.totalPages}
            totalItems={trackingEventsPagination.totalItems}
            pageSize={trackingEventsPagination.pageSize}
            pageSizeOptions={[5, 10, 20, 50]}
            itemLabel="mốc vận chuyển"
            compact
            ariaLabel="Phân trang hành trình quét vận chuyển"
            onPageChange={trackingEventsPagination.setPage}
            onPageSizeChange={trackingEventsPagination.setPageSize}
          />
        </div>
      ) : null}
    </>
  );
}

export function OrderDetailClient({
  orderCode,
  emailAccessToken = null,
  initialAction = null,
  initialSection = null,
}: OrderDetailClientProps) {
  const socketRef = useRef<Socket | null>(null);

  const [loading, setLoading] = useState(true);
  const [accessMode, setAccessMode] = useState<OrderAccessViewMode>(
    'INLINE_VERIFY_REQUIRED',
  );
  const [inlineContact, setInlineContact] = useState('');
  const [inlineVerifying, setInlineVerifying] = useState(false);
  const [inlineVerifyError, setInlineVerifyError] = useState<string | null>(
    null,
  );
  const [inlineVerifiedContact, setInlineVerifiedContact] = useState('');
  const didInitialSectionScrollRef = useRef(false);
  const [order, setOrder] = useState<OrderDTO | null>(null);
  const [rmaList, setRmaList] = useState<RmaRequestDTO[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [realtimeBanner, setRealtimeBanner] = useState<string | null>(null);
  const [taxDocsRefreshTick, setTaxDocsRefreshTick] = useState(0);
  const [packPhotoFailed, setPackPhotoFailed] = useState(false);
  const [sepayQrStage, setSepayQrStage] = useState<0 | 1 | 2>(0);
  const [sepayCopiedKey, setSepayCopiedKey] = useState<string | null>(null);
  const [copiedTrackingCode, setCopiedTrackingCode] = useState<string | null>(null);
  const [checkingSePay, setCheckingSePay] = useState(false);
  const [simulatingSePay, setSimulatingSePay] = useState(false);
  const [allowPaymentSimulation, setAllowPaymentSimulation] = useState<boolean>(
    () =>
      process.env.NODE_ENV !== 'production' &&
      process.env.NEXT_PUBLIC_PAYMENT_MODE !== 'live',
  );
  const [sepayNotice, setSepayNotice] = useState<{
    kind: 'info' | 'success' | 'warning';
    text: string;
  } | null>(null);

  // 1-Click RMA Modal state
  const [rmaModalOpen, setRmaModalOpen] = useState(false);
  const [rmaItemId, setRmaItemId] = useState('');
  const [rmaType, setRmaType] = useState<RmaType>(RmaType.SIZE_EXCHANGE);
  const [rmaExchangeMode, setRmaExchangeMode] = useState<RmaExchangeMode>(
    RmaExchangeMode.INSTANT_2WAY,
  );
  const [rmaReason, setRmaReason] = useState<RmaReasonCode>(
    RmaReasonCode.SAI_KICH_CO_CHAT,
  );
  const [rmaTargetSkuId, setRmaTargetSkuId] = useState('');
  const [rmaExchangeSkus, setRmaExchangeSkus] = useState<ExchangeSkuInput[]>([]);
  const [loadingExchangeSkus, setLoadingExchangeSkus] = useState(false);
  const [exchangeSkuError, setExchangeSkuError] = useState<string | null>(null);
  const [exchangeSkuReloadNonce, setExchangeSkuReloadNonce] = useState(0);
  const exchangeSkuCacheRef = useRef<Map<string, ExchangeSkuInput[]>>(new Map());
  const autoOpenedRmaRef = useRef(false);
  const [rmaNote, setRmaNote] = useState('');
  const [rmaEvidencePhotos, setRmaEvidencePhotos] = useState<UploadedRmaEvidence[]>([]);
  const [uploadingEvidence, setUploadingEvidence] = useState(false);
  const [rmaUploadError, setRmaUploadError] = useState<string | null>(null);
  const rmaFileInputRef = useRef<HTMLInputElement | null>(null);
  const [submittingRma, setSubmittingRma] = useState(false);
  const [rmaModalError, setRmaModalError] = useState<string | null>(null);
  const [rmaFeedback, setRmaFeedback] = useState<string | null>(null);

  // Customer Self-Cancel state (enabled for AWAITING_PAYMENT | CONFIRMED)
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState<string>(CANCEL_REASON_OPTIONS[0]);
  const [cancellingOrder, setCancellingOrder] = useState(false);
  const [cancelFeedback, setCancelFeedback] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);

  // Verified Fit Review Form state (unlocked ONLY when status === DELIVERED)
  const [reviewItemId, setReviewItemId] = useState('');
  const [rating, setRating] = useState(5);
  const [fitFeedback, setFitFeedback] = useState<FitFeedback>(FitFeedback.TRUE_TO_SIZE);
  const [reviewerHeightCm, setReviewerHeightCm] = useState('172');
  const [reviewerWeightKg, setReviewerWeightKg] = useState('66');
  const [reviewComment, setReviewComment] = useState('');
  const [reviewPhotos, setReviewPhotos] = useState<UploadedRmaEvidence[]>([]);
  const [reviewPhotoUrlInput, setReviewPhotoUrlInput] = useState('');
  const [uploadingReviewPhoto, setUploadingReviewPhoto] = useState(false);
  const [reviewPhotoError, setReviewPhotoError] = useState<string | null>(null);
  const reviewPhotoFileInputRef = useRef<HTMLInputElement | null>(null);
  const [submittingReview, setSubmittingReview] = useState(false);
  const [reviewSuccess, setReviewSuccess] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);

  // 1-Click Reorder state
  const [reordering, setReordering] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const fetchingOrderRef = useRef(false);
  const lastFetchedTokenRef = useRef<string | null>(null);

  useScrollLock(rmaModalOpen);

  const fetchOrderAndRma = useCallback(async () => {
    fetchingOrderRef.current = true;
    const activeToken = getStoredSession()?.accessToken ?? null;
    const resolved = await resolveOrderDetailViewFlow({
      orderCode,
      emailAccessToken,
      hasAccessToken: Boolean(activeToken),
      fetchOwnerOrder: (code) =>
        apiFetch<OrderDTO>(
          `/bff/v1/storefront/orders/${encodeURIComponent(code)}`,
        ),
      fetchOwnerRmas: (code) =>
        apiFetch<RmaRequestDTO[]>(
          `/bff/v1/storefront/orders/${encodeURIComponent(code)}/rma`,
        ),
      fetchEmailOrder: (code, token) =>
        apiFetch<unknown>(
          `/bff/v1/storefront/orders/email-access/${encodeURIComponent(code)}?t=${encodeURIComponent(token)}`,
          { skipAuthRefresh: true, timeoutMs: 10_000 },
        ),
    });

    setAccessMode(resolved.mode);

    if (resolved.order) {
      lastFetchedTokenRef.current =
        resolved.mode === 'OWNER_AUTHENTICATED'
          ? (getStoredSession()?.accessToken ?? null)
          : null;
      setAuthRequired(false);
      setOrder(resolved.order);
      setRmaList(resolved.rmas);
      setPackPhotoFailed(false);
      setSepayQrStage(0);
      setErrorMsg(null);
      const firstReturnable =
        resolved.order.items.find(
          (i) =>
            i.isReturnable &&
            resolveOrderItemPolicy(i).exchangePolicy !==
              ExchangePolicy.NON_EXCHANGEABLE_HYGIENE,
        ) ?? resolved.order.items[0];
      if (firstReturnable) {
        setRmaItemId((prev) => prev || firstReturnable.id);
        setReviewItemId((prev) => prev || firstReturnable.id);
      }
    } else {
      setOrder(null);
      setRmaList([]);
      setAuthRequired(resolved.mode === 'INLINE_VERIFY_REQUIRED');
      setErrorMsg(resolved.messageVi);
    }

    fetchingOrderRef.current = false;
    setLoading(false);
  }, [emailAccessToken, orderCode]);

  const handleInlineOrderVerify = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const cleanContact = inlineContact.trim();
      if (!cleanContact) {
        setInlineVerifyError(
          'Vui lòng nhập Số điện thoại hoặc Email đã dùng khi đặt đơn hàng này.',
        );
        return;
      }
      setInlineVerifying(true);
      setInlineVerifyError(null);

      const params = new URLSearchParams();
      params.set('orderCode', orderCode.trim());
      params.set('contact', cleanContact);
      if (cleanContact.includes('@')) {
        params.set('email', cleanContact);
      } else {
        params.set('phone', cleanContact);
      }

      const res = await apiFetch<unknown>(
        `/bff/v1/storefront/orders/lookup?${params.toString()}`,
        { skipAuthRefresh: true, timeoutMs: 10_000 },
      );

      setInlineVerifying(false);
      if (!res.ok || !res.data) {
        setInlineVerifyError(
          res.status === 429
            ? 'Bạn đã thử xác nhận quá nhiều lần trong 1 phút. Vui lòng đợi vài giây rồi thử lại.'
            : res.error?.message ||
                'Số điện thoại hoặc Email chưa khớp với đơn hàng này. Vui lòng kiểm tra lại.',
        );
        return;
      }

      const adapted = adaptLookupPayloadToOrderView(res.data);
      setInlineVerifiedContact(cleanContact);
      setAccessMode('INLINE_LOOKUP');
      setAuthRequired(false);
      setErrorMsg(null);
      setOrder(adapted.order);
      setRmaList(adapted.rmas);
    },
    [inlineContact, orderCode],
  );

  useEffect(() => {
    void fetchOrderAndRma();
    return subscribeSession(() => {
      const nextToken = getStoredSession()?.accessToken ?? null;
      if (
        nextToken &&
        !fetchingOrderRef.current &&
        nextToken !== lastFetchedTokenRef.current
      ) {
        setLoading(true);
        void fetchOrderAndRma();
      }
    });
  }, [fetchOrderAndRma]);

  const handleCopySePayField = useCallback(async (key: string, value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setSepayCopiedKey(key);
      window.setTimeout(() => {
        setSepayCopiedKey((prev) => (prev === key ? null : prev));
      }, 2000);
    } catch {
      // Ignore clipboard restrictions
    }
  }, []);

  const handleCheckSePayOrderStatus = useCallback(async () => {
    if (!order || checkingSePay) return;
    setCheckingSePay(true);
    setSepayNotice(null);

    const res = await apiFetch<SePayOrderStatusDTO>(
      `/bff/v1/storefront/payments/sepay/status/${encodeURIComponent(order.orderCode)}`,
      { timeoutMs: 12_000 },
    );

    setCheckingSePay(false);
    if (!res.ok || !res.data) {
      setSepayNotice({
        kind: 'warning',
        text:
          res.error?.message ||
          'Chưa thể kiểm tra trạng thái thanh toán SePay lúc này. Vui lòng thử lại sau giây lát.',
      });
      return;
    }

    if (res.data.paid) {
      setSepayNotice({
        kind: 'success',
        text:
          res.data.message ||
          'SePay đã xác nhận thanh toán thành công! Đang cập nhật trạng thái đơn hàng...',
      });
      await fetchOrderAndRma();
      return;
    }

    setSepayNotice({
      kind: 'info',
      text:
        res.data.message ||
        'Chưa ghi nhận chuyển khoản mới. Nếu bạn vừa chuyển, vui lòng đợi 5–15 giây rồi kiểm tra lại.',
    });
  }, [checkingSePay, fetchOrderAndRma, order]);

  useEffect(() => {
    if (process.env.NODE_ENV === 'production') {
      setAllowPaymentSimulation(false);
      return;
    }
    let cancelled = false;
    void apiFetch<{ allowPaymentSimulation?: boolean }>(
      '/bff/v1/storefront/bootstrap',
      { skipAuthRefresh: true },
    ).then((res) => {
      if (cancelled || !res.ok || !res.data) return;
      if (typeof res.data.allowPaymentSimulation === 'boolean') {
        setAllowPaymentSimulation(res.data.allowPaymentSimulation);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSimulateSePayOrder = useCallback(async () => {
    if (
      !order ||
      simulatingSePay ||
      !allowPaymentSimulation ||
      process.env.NODE_ENV === 'production'
    ) {
      return;
    }
    setSimulatingSePay(true);
    setSepayNotice(null);

    const res = await apiFetch<Record<string, unknown>>(
      '/bff/v1/storefront/payments/sepay/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          orderId: order.id,
          orderCode: order.orderCode,
          amountVnd: order.totalAmountVnd,
        }),
      },
    );

    setSimulatingSePay(false);
    if (!res.ok) {
      setSepayNotice({
        kind: 'warning',
        text: res.error?.message || 'Không thể giả lập chuyển khoản SePay lúc này.',
      });
      return;
    }

    setSepayNotice({
      kind: 'success',
      text: `Đã giả lập chuyển khoản SePay thành công cho đơn #${order.orderCode}.`,
    });
    await fetchOrderAndRma();
  }, [allowPaymentSimulation, fetchOrderAndRma, order, simulatingSePay]);

  // Pre-populate reviewer height/weight from CustomerBodyProfile if logged in
  useEffect(() => {
    const session = getStoredSession();
    if (!session?.accessToken) return;
    let cancelled = false;

    void apiFetch<CustomerBodyProfileDto>('/bff/v1/customers/me/body-profile').then(
      (res) => {
        if (cancelled || !res.ok || !res.data) return;
        setReviewerHeightCm(String(res.data.heightCm));
        setReviewerWeightKg(String(res.data.weightKg));
      },
    );

    return () => {
      cancelled = true;
    };
  }, []);

  // Realtime Socket.io `order:subscribe` for live status transitions (`order:paid`, `order:updated`, `payment:late-alert`)
  useEffect(() => {
    try {
      const socket = createStorefrontSocket({
        reconnectionAttempts: 3,
        timeout: 5000,
      });
      socketRef.current = socket;

      socket.on('connect', () => {
        socket.emit('order:subscribe', { orderId: orderCode, orderCode });
      });

      socket.on('order:paid', () => {
        setRealtimeBanner('Đã nhận thanh toán thành công — Đơn hàng đã được xác nhận!');
        setTaxDocsRefreshTick((prev) => prev + 1);
        void fetchOrderAndRma();
      });

      socket.on('order:updated', (payload: { status?: OrderStatus }) => {
        if (payload?.status) {
          setRealtimeBanner(
            `Trạng thái đơn hàng vừa cập nhật: ${ORDER_STATUS_LABELS[payload.status] ?? payload.status}`,
          );
        }
        setTaxDocsRefreshTick((prev) => prev + 1);
        void fetchOrderAndRma();
      });

      socket.on('payment:late-alert', (payload?: { message?: string }) => {
        setRealtimeBanner(
          payload?.message?.trim() ||
            'Hệ thống vừa ghi nhận giao dịch chuyển khoản VietQR trễ sau 15 phút giữ kho — bộ phận Tài chính & CSKH sẽ đối soát hoàn tiền tự động cho bạn.',
        );
        setTaxDocsRefreshTick((prev) => prev + 1);
        void fetchOrderAndRma();
      });
    } catch {
      // Realtime socket optional when offline
    }

    const onVisibilityChange = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        !fetchingOrderRef.current
      ) {
        setTaxDocsRefreshTick((prev) => prev + 1);
        void fetchOrderAndRma();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
    };
  }, [fetchOrderAndRma, orderCode]);

  // Escape closes RMA modal
  useEffect(() => {
    if (!rmaModalOpen) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setRmaModalOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [rmaModalOpen]);

  const isDelivered =
    order?.status === OrderStatus.DELIVERED || order?.status === OrderStatus.COMPLETED;

  const warrantyStatus = useMemo(
    () =>
      order
        ? computeWarranty365Status(
            order.status,
            order.deliveredAt ?? order.completedAt,
            order.updatedAt || order.createdAt,
          )
        : null,
    [order],
  );

  const isWithin14DayExchangeWindow = Boolean(
    isDelivered &&
      (!warrantyStatus?.expiresAtIso || warrantyStatus.remainingExchangeDays > 0),
  );
  const hasActiveOrderWarranty365 = Boolean(
    isDelivered &&
      warrantyStatus?.state === 'active' &&
      (!warrantyStatus.expiresAtIso || warrantyStatus.remainingWarrantyDays > 0),
  );

  const isOwnerAuthenticated = accessMode === 'OWNER_AUTHENTICATED';
  const isGuestVerifiedOrderView =
    accessMode === 'EMAIL_VERIFIED' || accessMode === 'INLINE_LOOKUP';
  const loginReturnPath = useMemo(
    () =>
      buildEmailOrderLoginReturnPath(
        orderCode,
        initialAction,
        initialSection,
      ),
    [initialAction, initialSection, orderCode],
  );

  const canCustomerCancel =
    isOwnerAuthenticated &&
    (order?.status === OrderStatus.AWAITING_PAYMENT ||
      order?.status === OrderStatus.CONFIRMED);

  // Auto-open RMA modal once when deep-linked via ?openRma=1 on eligible orders
  useEffect(() => {
    autoOpenedRmaRef.current = false;
  }, [orderCode]);

  useEffect(() => {
    if (autoOpenedRmaRef.current || !order || typeof window === 'undefined') {
      return;
    }
    const openRmaParam = new URLSearchParams(window.location.search).get('openRma');
    const shouldAutoOpen =
      openRmaParam === '1' || openRmaParam?.toLowerCase() === 'true';
    if (!shouldAutoOpen) {
      return;
    }
    autoOpenedRmaRef.current = true;
    if (isDelivered) {
      setRmaFeedback(null);
      setRmaUploadError(null);
      setRmaModalError(null);
      setRmaModalOpen(true);
    }
  }, [isDelivered, order]);

  const selectedRmaItem = useMemo<OrderItemWithOptionalSlug | null>(
    () =>
      order?.items.find((i) => i.id === rmaItemId) ??
      order?.items.find((i) => {
        const pol = resolveOrderItemPolicy(i);
        return (
          pol.exchangePolicy !== ExchangePolicy.NON_EXCHANGEABLE_HYGIENE &&
          (i.isReturnable || pol.warrantyPolicy !== WarrantyPolicy.NONE)
        );
      }) ??
      order?.items[0] ??
      null,
    [order?.items, rmaItemId],
  );

  const selectedRmaPolicy = useMemo(
    () => (selectedRmaItem ? resolveOrderItemPolicy(selectedRmaItem) : null),
    [selectedRmaItem],
  );
  const isSelectedHygieneLocked =
    selectedRmaPolicy?.exchangePolicy === ExchangePolicy.NON_EXCHANGEABLE_HYGIENE;
  const isSelectedPromoSizeOnly =
    selectedRmaPolicy?.exchangePolicy === ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY;
  const isSelectedWarrantyEligible =
    hasActiveOrderWarranty365 &&
    selectedRmaPolicy?.warrantyPolicy !== WarrantyPolicy.NONE;

  useEffect(() => {
    if (!isWithin14DayExchangeWindow && isSelectedWarrantyEligible) {
      if (rmaType !== RmaType.WARRANTY_REPAIR) {
        setRmaType(RmaType.WARRANTY_REPAIR);
        setRmaExchangeMode(RmaExchangeMode.STANDARD_QC);
        setRmaReason(RmaReasonCode.LOI_SAN_XUAT);
      }
      return;
    }
    if (
      isSelectedPromoSizeOnly &&
      rmaType !== RmaType.SIZE_EXCHANGE &&
      rmaType !== RmaType.WARRANTY_REPAIR
    ) {
      setRmaType(RmaType.SIZE_EXCHANGE);
    }
  }, [
    isSelectedPromoSizeOnly,
    isSelectedWarrantyEligible,
    isWithin14DayExchangeWindow,
    rmaType,
  ]);

  const needsTargetSku = requiresTargetSku(rmaType);

  useEffect(() => {
    if (!rmaModalOpen || !needsTargetSku || !selectedRmaItem) {
      setLoadingExchangeSkus(false);
      setExchangeSkuError(null);
      return undefined;
    }

    const cacheKey = `${selectedRmaItem.productId}:${selectedRmaItem.skuId}`;
    const cached = exchangeSkuCacheRef.current.get(cacheKey);
    if (cached) {
      setRmaExchangeSkus(cached);
      setExchangeSkuError(null);
      setLoadingExchangeSkus(false);
      return undefined;
    }

    let cancelled = false;
    setLoadingExchangeSkus(true);
    setExchangeSkuError(null);
    setRmaExchangeSkus([]);
    setRmaTargetSkuId('');

    void fetchExchangeSkusForOrderItem(selectedRmaItem).then((res) => {
      if (cancelled) return;
      setLoadingExchangeSkus(false);
      if (res.ok) {
        exchangeSkuCacheRef.current.set(cacheKey, res.skus);
        setRmaExchangeSkus(res.skus);
        setExchangeSkuError(null);
      } else {
        setRmaExchangeSkus([]);
        setExchangeSkuError(res.error);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [exchangeSkuReloadNonce, needsTargetSku, rmaModalOpen, selectedRmaItem]);

  const eligibleExchangeSkus = useMemo(() => {
    if (!selectedRmaItem || !needsTargetSku) {
      return [];
    }
    return filterEligibleExchangeSkus(
      rmaExchangeSkus,
      selectedRmaItem.skuId,
      rmaType,
      {
        currentColorName: selectedRmaItem.colorName,
        currentVariantId: selectedRmaItem.variantId,
        currentSizeCode: selectedRmaItem.sizeCode,
        currentUnitPriceVnd: selectedRmaItem.unitPriceVnd,
      },
    );
  }, [needsTargetSku, rmaExchangeSkus, rmaType, selectedRmaItem]);

  useEffect(() => {
    if (!needsTargetSku) {
      setRmaTargetSkuId('');
      return;
    }
    if (loadingExchangeSkus) {
      return;
    }
    setRmaTargetSkuId((prev) => {
      const stillValid = eligibleExchangeSkus.some(
        (sku) => sku.id === prev && sku.inStock,
      );
      if (stillValid) return prev;
      return pickDefaultTargetSkuId(eligibleExchangeSkus);
    });
  }, [eligibleExchangeSkus, loadingExchangeSkus, needsTargetSku]);

  const selectedTargetSku = useMemo(
    () => eligibleExchangeSkus.find((sku) => sku.id === rmaTargetSkuId) ?? null,
    [eligibleExchangeSkus, rmaTargetSkuId],
  );

  const hasInStockExchangeSku = useMemo(
    () => eligibleExchangeSkus.some((sku) => sku.inStock),
    [eligibleExchangeSkus],
  );

  const hasValidTargetSku =
    !needsTargetSku ||
    (isValidRmaUuid(rmaTargetSkuId) && Boolean(selectedTargetSku?.inStock));

  const isRmaSubmitDisabled =
    submittingRma ||
    uploadingEvidence ||
    !rmaItemId ||
    isSelectedHygieneLocked ||
    (rmaType === RmaType.WARRANTY_REPAIR && !isSelectedWarrantyEligible) ||
    (rmaType !== RmaType.WARRANTY_REPAIR && !isWithin14DayExchangeWindow) ||
    (needsTargetSku && (loadingExchangeSkus || !hasValidTargetSku));

  const selectedReviewItem = useMemo(
    () => order?.items.find((i) => i.id === reviewItemId) ?? order?.items[0] ?? null,
    [order?.items, reviewItemId],
  );

  const handleSelectRmaEvidenceFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (selectedFiles.length === 0) return;

    setRmaUploadError(null);
    const remainingSlots = MAX_RMA_EVIDENCE_PHOTOS - rmaEvidencePhotos.length;
    if (remainingSlots <= 0) {
      setRmaUploadError(
        `Bạn đã tải đủ tối đa ${MAX_RMA_EVIDENCE_PHOTOS} ảnh minh chứng cho yêu cầu RMA.`,
      );
      return;
    }

    const filesToProcess = selectedFiles.slice(0, remainingSlots);
    if (selectedFiles.length > remainingSlots) {
      setRmaUploadError(
        `Tối đa ${MAX_RMA_EVIDENCE_PHOTOS} ảnh minh chứng — chỉ tải lên ${remainingSlots} ảnh đầu tiên.`,
      );
    }

    setUploadingEvidence(true);
    const newlyUploaded: UploadedRmaEvidence[] = [];

    for (const file of filesToProcess) {
      if (!ALLOWED_RMA_IMAGE_MIMES.has(file.type)) {
        setRmaUploadError(
          `Tệp "${file.name}" không đúng định dạng. Chỉ chấp nhận ảnh JPEG, PNG hoặc WebP.`,
        );
        continue;
      }
      if (file.size > MAX_RMA_EVIDENCE_BYTES) {
        setRmaUploadError(
          `Tệp "${file.name}" vượt quá dung lượng tối đa 5MB mỗi ảnh.`,
        );
        continue;
      }
      const validMagic = await hasValidClientImageMagicBytes(file);
      if (!validMagic) {
        setRmaUploadError(
          `Tệp "${file.name}" không đạt kiểm tra nội dung ảnh thực (JPEG/PNG/WebP).`,
        );
        continue;
      }

      const formData = new FormData();
      formData.append('file', file);
      formData.append('fileName', file.name);
      formData.append('mimeType', file.type);

      const uploadRes = await apiFetch<RmaEvidenceUploadResponse>(
        '/bff/v1/storefront/rma/evidence-upload',
        {
          method: 'POST',
          body: formData,
          timeoutMs: 25_000,
        },
      );

      const rawUploadedUrl =
        uploadRes.data?.url ||
        uploadRes.data?.publicUrl ||
        uploadRes.data?.processedUrl ||
        uploadRes.data?.originalUrl ||
        null;
      const uploadedUrl = sanitizeSafeMediaUrl(rawUploadedUrl);

      if (!uploadRes.ok || !uploadedUrl) {
        setRmaUploadError(
          uploadRes.error?.message ||
            `Không thể tải lên ảnh "${file.name}". Vui lòng thử lại.`,
        );
        continue;
      }

      newlyUploaded.push({
        url: uploadedUrl,
        objectKey: uploadRes.data?.objectKey,
        fileName: file.name,
      });
    }

    if (newlyUploaded.length > 0) {
      setRmaEvidencePhotos((prev) =>
        [...prev, ...newlyUploaded].slice(0, MAX_RMA_EVIDENCE_PHOTOS),
      );
    }
    setUploadingEvidence(false);
  };

  const handleRemoveRmaEvidence = (urlToRemove: string) => {
    setRmaEvidencePhotos((prev) => prev.filter((item) => item.url !== urlToRemove));
    setRmaUploadError(null);
  };

  const handleConfirmCancelOrder = async () => {
    if (!order || !canCustomerCancel) return;
    setCancellingOrder(true);
    setCancelError(null);
    setCancelFeedback(null);

    const res = await apiFetch<OrderDTO>(
      `/bff/v1/storefront/orders/${encodeURIComponent(order.orderCode)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({
          reason: cancelReason.trim() || 'Khách hàng chủ động hủy đơn hàng',
        }),
      },
    );

    setCancellingOrder(false);
    if (res.ok) {
      setCancelConfirmOpen(false);
      if (res.data && res.data.orderCode) {
        setOrder(res.data);
      }
      setCancelFeedback(
        `Đã hủy đơn hàng #${order.orderCode} thành công. Tồn kho giữ chỗ và mã ưu đãi (nếu có) đã được giải phóng.`,
      );
      await fetchOrderAndRma();
    } else {
      setCancelError(
        res.error?.message ||
          'Chưa thể hủy đơn hàng lúc này. Vui lòng kiểm tra trạng thái đơn hoặc đăng nhập đúng tài khoản đặt hàng.',
      );
    }
  };

  const handleSubmitRma = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!order || !rmaItemId || uploadingEvidence) return;

    setRmaModalError(null);
    setRmaFeedback(null);

    if (isSelectedHygieneLocked) {
      setRmaModalError(
        'Sản phẩm Nước hoa, Đồ lót (Boxer) và Tất/Vớ không áp dụng đổi trả vì lý do vệ sinh & niêm phong.',
      );
      return;
    }
    if (
      isSelectedPromoSizeOnly &&
      rmaType !== RmaType.SIZE_EXCHANGE &&
      rmaType !== RmaType.WARRANTY_REPAIR
    ) {
      setRmaModalError(
        'Sản phẩm ưu đãi sâu ≥ 20% chỉ hỗ trợ đổi size trong 14 ngày hoặc Bảo hành sửa chữa 365 ngày.',
      );
      return;
    }

    const isNonExchangeType =
      rmaType === RmaType.RETURN_REFUND || rmaType === RmaType.WARRANTY_REPAIR;
    const built = buildCreateRmaPayload({
      orderItemId: rmaItemId,
      qty: 1,
      type: rmaType,
      exchangeMode: isNonExchangeType
        ? RmaExchangeMode.STANDARD_QC
        : rmaExchangeMode,
      reasonCode:
        rmaType === RmaType.WARRANTY_REPAIR
          ? rmaReason === RmaReasonCode.KHAC
            ? RmaReasonCode.KHAC
            : RmaReasonCode.LOI_SAN_XUAT
          : rmaReason,
      targetSkuId: needsTargetSku ? rmaTargetSkuId : undefined,
      customerNote: rmaNote,
      evidencePhotoUrls: rmaEvidencePhotos.map((photo) => photo.url),
    });

    if (!built.ok) {
      setRmaModalError(built.error);
      return;
    }

    setSubmittingRma(true);

    const res = await apiFetch<RmaRequestDTO>(
      `/bff/v1/storefront/orders/${encodeURIComponent(order.orderCode)}/rma`,
      {
        method: 'POST',
        body: JSON.stringify(built.payload),
      },
    );

    setSubmittingRma(false);
    if (res.ok && res.data) {
      setRmaModalOpen(false);
      setRmaNote('');
      setRmaEvidencePhotos([]);
      setRmaUploadError(null);
      setRmaModalError(null);
      setRmaFeedback(`Đã tạo yêu cầu đổi/trả #${res.data.rmaCode} thành công.`);
      await fetchOrderAndRma();
    } else {
      const errMessage =
        res.error?.message ||
        'Chưa thể tạo yêu cầu đổi/trả (vui lòng đăng nhập đúng tài khoản đặt hàng).';
      setRmaModalError(errMessage);
      setRmaFeedback(errMessage);
    }
  };

  const handleSelectReviewPhotoFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (selectedFiles.length === 0) return;

    setReviewPhotoError(null);
    const remainingSlots = MAX_RMA_EVIDENCE_PHOTOS - reviewPhotos.length;
    if (remainingSlots <= 0) {
      setReviewPhotoError(`Tối đa ${MAX_RMA_EVIDENCE_PHOTOS} ảnh thực tế cho mỗi đánh giá.`);
      return;
    }

    const filesToProcess = selectedFiles.slice(0, remainingSlots);
    setUploadingReviewPhoto(true);
    const uploaded: UploadedRmaEvidence[] = [];

    for (const file of filesToProcess) {
      if (!ALLOWED_RMA_IMAGE_MIMES.has(file.type)) {
        setReviewPhotoError(`Tệp "${file.name}" chỉ hỗ trợ JPEG, PNG hoặc WebP.`);
        continue;
      }
      if (file.size > MAX_RMA_EVIDENCE_BYTES) {
        setReviewPhotoError(`Tệp "${file.name}" vượt quá giới hạn 5MB.`);
        continue;
      }
      const validMagic = await hasValidClientImageMagicBytes(file);
      if (!validMagic) {
        setReviewPhotoError(`Tệp "${file.name}" không đúng định dạng ảnh thực.`);
        continue;
      }

      const formData = new FormData();
      formData.append('file', file);
      formData.append('fileName', file.name);
      formData.append('mimeType', file.type);

      const uploadRes = await apiFetch<RmaEvidenceUploadResponse>(
        '/bff/v1/storefront/rma/evidence-upload',
        {
          method: 'POST',
          body: formData,
          timeoutMs: 25_000,
        },
      );

      const rawUploadedUrl =
        uploadRes.data?.url ||
        uploadRes.data?.publicUrl ||
        uploadRes.data?.processedUrl ||
        uploadRes.data?.originalUrl ||
        null;
      const uploadedUrl = sanitizeSafeMediaUrl(rawUploadedUrl);

      if (!uploadRes.ok || !uploadedUrl) {
        setReviewPhotoError(
          uploadRes.error?.message || `Không thể tải ảnh "${file.name}".`,
        );
        continue;
      }

      uploaded.push({
        url: uploadedUrl,
        objectKey: uploadRes.data?.objectKey,
        fileName: file.name,
      });
    }

    if (uploaded.length > 0) {
      setReviewPhotos((prev) =>
        [...prev, ...uploaded].slice(0, MAX_RMA_EVIDENCE_PHOTOS),
      );
    }
    setUploadingReviewPhoto(false);
  };

  const handleAddReviewPhotoUrl = () => {
    const trimmed = reviewPhotoUrlInput.trim();
    if (!trimmed) return;
    const isSafeReviewPhotoUrl =
      (/^https?:\/\/.+/i.test(trimmed) || trimmed.startsWith('/media/')) &&
      trimmed.length <= 1000;
    if (!isSafeReviewPhotoUrl) {
      setReviewPhotoError(
        'Ảnh đánh giá chỉ chấp nhận URL ảnh hợp lệ (https://, http:// hoặc /media/).',
      );
      return;
    }
    if (reviewPhotos.length >= MAX_RMA_EVIDENCE_PHOTOS) {
      setReviewPhotoError(`Tối đa ${MAX_RMA_EVIDENCE_PHOTOS} ảnh cho mỗi đánh giá.`);
      return;
    }
    setReviewPhotoError(null);
    setReviewPhotos((prev) => [
      ...prev,
      { url: trimmed, fileName: `photo-${prev.length + 1}` },
    ]);
    setReviewPhotoUrlInput('');
  };

  const handleReorderClick = async () => {
    if (!order || reordering) return;
    setReordering(true);
    await executeOneClickReorder(order.orderCode, order.items);
    setReordering(false);
  };

  const handleSubmitVerifiedReview = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!order || !selectedReviewItem || uploadingReviewPhoto) return;

    setSubmittingReview(true);
    setReviewSuccess(null);
    setReviewError(null);

    const photoUrls = reviewPhotos.map((p) => p.url);
    const res = await apiFetch<VerifiedReviewDto>('/bff/v1/storefront/reviews', {
      method: 'POST',
      body: JSON.stringify({
        productId: selectedReviewItem.productId,
        skuId: selectedReviewItem.skuId,
        orderId: order.id,
        orderItemId: selectedReviewItem.id,
        rating,
        fitFeedback,
        reviewerHeightCm: Number(reviewerHeightCm),
        reviewerWeightKg: Number(reviewerWeightKg),
        sizePurchased: selectedReviewItem.sizeCode,
        comment: reviewComment.trim(),
        ...(photoUrls.length > 0 ? { photoUrls } : {}),
      }),
    });

    setSubmittingReview(false);
    if (res.ok) {
      const awarded = res.data?.loyaltyBonusAwardedPoints;
      setReviewComment('');
      setReviewPhotos([]);
      setReviewPhotoUrlInput('');
      setReviewSuccess(
        `Cảm ơn bạn đã gửi Đánh giá độ vừa cho ${selectedReviewItem.productName} (Size ${selectedReviewItem.sizeCode})${
          awarded && awarded > 0
            ? ` · Bạn vừa nhận +${awarded} điểm thưởng Loyalty!`
            : photoUrls.length > 0
              ? ' · Điểm thưởng Loyalty cho đánh giá kèm ảnh thực tế đang được cộng vào ví!'
              : '.'
        }`,
      );
    } else {
      setReviewError(
        res.error?.message ||
          'Vui lòng đăng nhập tài khoản đã mua đơn hàng này để gửi đánh giá xác thực.',
      );
    }
  };

  const shipmentsSectionRef = useRef<HTMLDivElement | null>(null);
  const orderItemsSectionRef = useRef<HTMLElement | null>(null);
  const rmaSectionRef = useRef<HTMLElement | null>(null);
  const warrantySectionRef = useRef<HTMLElement | null>(null);
  const reviewSectionRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    didInitialSectionScrollRef.current = false;
  }, [orderCode, initialAction, initialSection]);

  useEffect(() => {
    if (
      !order ||
      didInitialSectionScrollRef.current ||
      typeof window === 'undefined'
    ) {
      return;
    }
    const actionNorm = initialAction?.trim().toLowerCase() ?? '';
    const sectionNorm = initialSection?.trim().toLowerCase() ?? '';
    if (actionNorm !== 'review' && sectionNorm !== 'rma') return;

    didInitialSectionScrollRef.current = true;
    const raf = window.requestAnimationFrame(() => {
      if (actionNorm === 'review' && reviewSectionRef.current) {
        reviewSectionRef.current.scrollIntoView({
          behavior: 'smooth',
          block: 'start',
        });
      } else if (sectionNorm === 'rma') {
        const target = rmaSectionRef.current ?? warrantySectionRef.current;
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [initialAction, initialSection, order]);

  const allShipments = useMemo(() => {
    if (!order) return [];
    if (Array.isArray(order.shipments) && order.shipments.length > 0) {
      return order.shipments;
    }
    return order.shipment ? [order.shipment] : [];
  }, [order]);

  const orderItems = useMemo(() => order?.items ?? [], [order]);

  const shipmentsPagination = usePagination(allShipments, {
    initialPageSize: 5,
    resetDeps: [orderCode],
  });
  const orderItemsPagination = usePagination(orderItems, {
    initialPageSize: 10,
    resetDeps: [orderCode],
  });
  const rmaPagination = usePagination(rmaList, {
    initialPageSize: 5,
    resetDeps: [orderCode],
  });

  if (loading) {
    return (
      <div className="mx-auto max-w-6xl px-6 py-16 text-center text-sm text-[#666660]">
        Đang tải chi tiết đơn hàng #{orderCode}...
      </div>
    );
  }

  if (!order) {
    if (accessMode === 'ORDER_NOT_FOUND') {
      return (
        <div className="mx-auto max-w-xl px-5 py-16 text-center sm:px-6 sm:py-20">
          <div
            data-testid="order-not-found-card"
            className="rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-7 sm:p-10"
          >
            <p className="eyebrow text-[#666660]">Theo dõi đơn hàng</p>
            <h1 className="mt-2 break-words text-2xl font-semibold tracking-tight text-[#111111] sm:text-3xl">
              Không tìm thấy đơn hàng{' '}
              <span className="font-mono">#{orderCode}</span>
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-[#666660]">
              {errorMsg || buildOrderNotFoundMessageVi(orderCode)}
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <Link
                href="/tra-cuu-don-hang"
                className="inline-flex items-center justify-center rounded-none bg-[#1C2024] px-5 py-2.5 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Tra cứu đơn hàng khác
              </Link>
              <Link
                href="/bo-suu-tap"
                className="inline-flex items-center justify-center rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-5 py-2.5 text-xs font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
              >
                Tiếp tục mua sắm
              </Link>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="mx-auto max-w-xl px-5 py-14 sm:px-6 sm:py-20">
        <div
          data-testid="inline-order-verify-form"
          className="rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-6 sm:p-9"
        >
          <p className="eyebrow text-[#666660]">
            Xác minh nhanh · TryVibe Fashion Store
          </p>
          <h1 className="mt-1.5 break-words text-2xl font-semibold tracking-tight text-[#111111] sm:text-3xl">
            Xem đơn hàng <span className="font-mono">#{orderCode}</span>
          </h1>
          <p className="mt-2.5 text-sm leading-relaxed text-[#666660]">
            {errorMsg ||
              'Nhập Số điện thoại hoặc Email đã dùng khi đặt hàng để mở xem ngay hành trình đơn hàng này trên điện thoại hoặc máy tính.'}
          </p>

          <form
            onSubmit={(e) => void handleInlineOrderVerify(e)}
            className="mt-5 space-y-3.5 text-left"
          >
            <label className="block text-xs text-[#666660]">
              Mã đơn hàng
              <input
                type="text"
                value={orderCode}
                readOnly
                className="mt-1 w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF]/80 px-3.5 py-2.5 font-mono text-sm font-semibold text-[#111111]"
              />
            </label>

            <label className="block text-xs text-[#666660]">
              Số điện thoại hoặc Email đặt hàng
              <input
                type="text"
                value={inlineContact}
                onChange={(e) => {
                  setInlineContact(e.target.value);
                  if (inlineVerifyError) setInlineVerifyError(null);
                }}
                placeholder="VD: 0901234567 hoặc tenban@gmail.com"
                data-testid="inline-order-verify-contact-input"
                className="mt-1 w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#666660]/70 focus:border-[#111111] focus:outline-none"
              />
            </label>

            {inlineVerifyError ? (
              <p
                role="alert"
                className="rounded-none border border-[#C81E1E]/30 bg-[#FEF2F2] px-3 py-2 text-xs font-medium text-[#C81E1E]"
              >
                {inlineVerifyError}
              </p>
            ) : null}

            <button
              type="submit"
              disabled={inlineVerifying}
              data-testid="inline-order-verify-submit-btn"
              className="flex h-11 w-full cursor-pointer items-center justify-center rounded-none bg-[#1C2024] px-5 text-xs font-semibold uppercase tracking-[0.1em] text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:opacity-50"
            >
              {inlineVerifying
                ? 'Đang xác minh đơn hàng...'
                : 'Xem chi tiết đơn hàng'}
            </button>
          </form>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-2.5 border-t border-[#E5E5E3] pt-4 text-xs">
            <Link
              href={`/dang-nhap?returnTo=${encodeURIComponent(loginReturnPath)}&reason=auth_required`}
              className="font-semibold text-[#111111] underline underline-offset-4 hover:text-[#000000]"
            >
              {authRequired
                ? 'Đăng nhập tài khoản đặt hàng →'
                : 'Đăng nhập tài khoản →'}
            </Link>
            <Link
              href="/tra-cuu-don-hang"
              className="text-[#666660] underline underline-offset-4 hover:text-[#111111]"
            >
              Tra cứu mã đơn khác
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const activeTimelineIdx = getOrderTimelineIndex(order.status);
  const linkedReplacementCode =
    order.replacementOrderCode ||
    rmaList.find((r) => Boolean(r.replacementOrderCode))?.replacementOrderCode ||
    null;
  const orderItemById = new Map(order.items.map((it) => [it.id, it]));
  const orderItemBySkuId = new Map(order.items.map((it) => [it.skuId, it]));

  const handleCopyTrackingCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedTrackingCode(code);
      window.setTimeout(() => {
        setCopiedTrackingCode((prev) => (prev === code ? null : prev));
      }, 2000);
    } catch {
      // Ignore clipboard restrictions
    }
  };

  return (
    <div
      data-testid={
        isGuestVerifiedOrderView
          ? 'email-verified-order-view'
          : 'owner-order-detail-view'
      }
      className="mx-auto max-w-[1200px] overflow-x-hidden px-4 pt-8 pb-24 sm:px-5 sm:pt-10 sm:pb-12 lg:px-[50px]"
    >
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#E5E5E3] pb-6 sm:pb-7">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <p className="eyebrow text-[#666660]">Theo dõi Đơn hàng Trực tuyến · TryVibe Fashion Store</p>
            {order.orderChannel ? (
              <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-0.5 text-[10px] font-medium text-[#111111]">
                {ORDER_CHANNEL_LABELS_VI[order.orderChannel] ?? order.orderChannel}
              </span>
            ) : null}
          </div>
          <h1 className="mt-1 break-words text-2xl font-semibold tracking-tight text-[#111111] sm:text-3xl lg:text-4xl">
            Đơn hàng <span className="font-mono">#{order.orderCode}</span>
          </h1>
          <p className="mt-1.5 text-xs leading-relaxed text-[#666660]">
            Đặt lúc{' '}
            <span className="whitespace-nowrap tabular-nums">
              {new Date(order.createdAt).toLocaleString('vi-VN')}
            </span>{' '}
            · Phương thức <strong className="text-[#111111]">{formatPaymentMethodVi(order.paymentMethod)}</strong> · Giao vận{' '}
            <strong className="text-[#111111]">{formatCarrierBadge(order.shippingMethod).label}</strong>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <span
            className={`whitespace-nowrap rounded-none px-3.5 py-1.5 text-xs font-semibold uppercase tracking-[0.1em] ${
              order.status === OrderStatus.DELIVERED || order.status === OrderStatus.COMPLETED
                ? 'bg-[#15803D] text-[#FFFFFF]'
                : order.status === OrderStatus.LATE_PAYMENT_NEEDS_REFUND ||
                    order.status === OrderStatus.CANCELLED ||
                    order.status === OrderStatus.FAILED_OUT_OF_STOCK
                  ? 'bg-[#C81E1E] text-[#FFFFFF]'
                  : 'bg-[#111111] text-[#FFFFFF]'
            }`}
          >
            {ORDER_STATUS_LABELS[order.status] ?? order.status}
          </span>

          {isOwnerAuthenticated ? (
            <button
              type="button"
              data-testid="order-detail-reorder-btn"
              disabled={reordering}
              onClick={() => void handleReorderClick()}
              className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-4 py-2 text-xs font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF] disabled:opacity-50"
            >
              {reordering ? 'Đang thêm vào giỏ...' : '↻ Mua lại 1 chạm'}
            </button>
          ) : null}

          {canCustomerCancel ? (
            <button
              type="button"
              data-testid="customer-cancel-order-btn"
              onClick={() => {
                setCancelError(null);
                setCancelConfirmOpen((prev) => !prev);
              }}
              className="whitespace-nowrap rounded-none border border-[#C81E1E]/40 bg-[#FFFFFF] px-4 py-2 text-xs font-semibold text-[#C81E1E] transition-colors hover:bg-[#C81E1E] hover:text-[#FFFFFF]"
            >
              Hủy đơn hàng
            </button>
          ) : null}

          {isOwnerAuthenticated && isDelivered ? (
            <button
              type="button"
              onClick={() => {
                setRmaFeedback(null);
                setRmaUploadError(null);
                setRmaModalError(null);
                setRmaModalOpen(true);
              }}
              className="whitespace-nowrap rounded-none bg-[#1C2024] px-4 py-2 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#000000]"
            >
              Đổi size / Trả hàng 1 chạm
            </button>
          ) : null}
        </div>
      </div>

      {isGuestVerifiedOrderView ? (
        <section
          data-testid="email-order-login-cta"
          className="mt-5 flex flex-col justify-between gap-3 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-4 text-xs sm:flex-row sm:items-center sm:p-5"
        >
          <div className="min-w-0 space-y-1">
            <p className="font-semibold text-[#111111]">
              Bạn đang xem nhanh đơn hàng #{order.orderCode} qua liên kết bảo mật
            </p>
            <p className="leading-relaxed text-[#666660]">
              Thông tin điện thoại và địa chỉ được che một phần để bảo vệ quyền riêng tư. Đăng nhập đúng tài khoản đặt hàng để viết đánh giá nhận +50 điểm thưởng, tải hóa đơn PDF hoặc yêu cầu đổi size 2 chiều.
            </p>
          </div>
          <Link
            href={`/dang-nhap?returnTo=${encodeURIComponent(loginReturnPath)}`}
            className="inline-flex shrink-0 items-center justify-center rounded-none bg-[#1C2024] px-4 py-2.5 text-center text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#000000]"
          >
            Đăng nhập để Viết đánh giá nhận điểm / Đổi size nhanh
          </Link>
        </section>
      ) : null}

      {/* Linked Replacement Order (ORD-EX-...) or Parent Order Card */}
      {linkedReplacementCode || order.parentOrderCode ? (
        <section
          data-testid="linked-replacement-order-card"
          className="mt-6 grid gap-3 sm:grid-cols-2"
        >
          {linkedReplacementCode ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-5 py-4 text-xs">
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
                  Đơn đổi thay thế liên kết (RMA)
                </p>
                <p className="mt-0.5 font-mono text-sm font-semibold text-[#111111]">
                  #{linkedReplacementCode}
                </p>
                <p className="mt-0.5 text-[11px] text-[#666660]">
                  TryVibe Fashion Store đã khởi tạo đơn hàng đổi thay thế riêng để bạn theo dõi giao nhận.
                </p>
              </div>
              <Link
                href={`/don-hang/${encodeURIComponent(linkedReplacementCode)}`}
                data-testid="linked-replacement-order-link"
                className="whitespace-nowrap rounded-none bg-[#1C2024] px-4 py-2 text-[11px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Xem đơn đổi #{linkedReplacementCode}
              </Link>
            </div>
          ) : null}

          {order.parentOrderCode ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-5 py-4 text-xs">
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
                  Đơn đổi size / màu từ đơn hàng gốc
                </p>
                <p className="mt-0.5 font-mono text-sm font-semibold text-[#111111]">
                  #{order.parentOrderCode}
                </p>
              </div>
              <Link
                href={`/don-hang/${encodeURIComponent(order.parentOrderCode)}`}
                data-testid="linked-parent-order-link"
                className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-4 py-2 text-[11px] font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF]"
              >
                Về đơn gốc #{order.parentOrderCode}
              </Link>
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Inline Customer Self-Cancel Confirmation Panel */}
      {canCustomerCancel && cancelConfirmOpen ? (
        <section
          data-testid="customer-cancel-confirm-panel"
          className="mt-6 rounded-none border border-[#C81E1E]/35 bg-[#FEF2F2] p-5 text-xs text-[#111111]"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="font-semibold uppercase tracking-[0.12em] text-[#C81E1E]">
                Xác nhận hủy đơn hàng #{order.orderCode}
              </p>
              <p className="mt-1 text-[#666660]">
                Hệ thống sẽ lập tức giải phóng tồn kho đang giữ và mở lại lượt sử dụng mã
                ưu đãi (nếu có). Thao tác này không thể hoàn tác.
              </p>
            </div>
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
            <label className="block">
              <span className="text-[11px] text-[#666660]">Lý do hủy đơn</span>
              <select
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                className="mt-1 w-full rounded-none border border-[#C81E1E]/30 bg-[#FFFFFF] px-3 py-2 text-xs text-[#111111]"
              >
                {CANCEL_REASON_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            </label>

            <div className="flex shrink-0 flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setCancelConfirmOpen(false)}
                disabled={cancellingOrder}
                className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-2 text-xs font-semibold text-[#111111] transition-colors hover:border-[#111111]"
              >
                Giữ lại đơn
              </button>
              <button
                type="button"
                data-testid="customer-cancel-confirm-btn"
                disabled={cancellingOrder}
                onClick={() => void handleConfirmCancelOrder()}
                className="whitespace-nowrap rounded-none bg-[#C81E1E] px-5 py-2 text-xs font-semibold text-[#FFFFFF] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {cancellingOrder ? 'Đang hủy đơn...' : 'Xác nhận hủy đơn'}
              </button>
            </div>
          </div>

          {cancelError ? (
            <p
              role="alert"
              className="mt-3 rounded-none border border-[#C81E1E]/35 bg-[#FFFFFF] px-3.5 py-2 text-xs text-[#C81E1E]"
            >
              {cancelError}
            </p>
          ) : null}
        </section>
      ) : null}

      {cancelFeedback ? (
        <div
          role="status"
          data-testid="customer-cancel-feedback"
          className="mt-6 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-5 py-3 text-xs font-medium text-[#111111]"
        >
          {cancelFeedback}
        </div>
      ) : null}

      {realtimeBanner ? (
        <div
          role="status"
          className="mt-6 rounded-none border border-[#15803D]/35 bg-[#F0FDF4] px-5 py-3 text-xs font-medium text-[#15803D]"
        >
          {realtimeBanner}
        </div>
      ) : null}

      {rmaFeedback ? (
        <div
          role="status"
          className="mt-5 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-5 py-3 text-xs text-[#111111]"
        >
          {rmaFeedback}
        </div>
      ) : null}

      {/* Special Terminal Status Alert */}
      {order.status === OrderStatus.LATE_PAYMENT_NEEDS_REFUND ||
      order.status === OrderStatus.CANCELLED ||
      order.status === OrderStatus.FAILED_OUT_OF_STOCK ? (
        <div className="mt-6 rounded-none border border-amber-400/70 bg-amber-50 p-5 text-sm text-amber-950">
          <p className="font-semibold">{ORDER_STATUS_LABELS[order.status]}</p>
          <p className="mt-1 text-xs">
            {order.cancelReason ||
              'Hệ thống đã ghi nhận trạng thái ngoại lệ và sẽ hỗ trợ hoàn tiền tự động nếu giao dịch phát sinh sau thời hạn giữ kho 15 phút.'}
          </p>
        </div>
      ) : null}

      {/* Compact SePay VietQR Payment Card while awaiting payment */}
      {order.status === OrderStatus.AWAITING_PAYMENT &&
      order.paymentMethod === PaymentMethod.VIETQR &&
      order.paymentIntent ? (
        (() => {
          const intent = order.paymentIntent;
          const isSePayLive = intent.providerMode === 'LIVE';
          const bankInfo = intent.bankInfo ?? null;
          const bankLabel = bankInfo?.bankName
            ? bankInfo.bankCode &&
              !bankInfo.bankName.toUpperCase().includes(bankInfo.bankCode.toUpperCase())
              ? `${bankInfo.bankName} (${bankInfo.bankCode})`
              : bankInfo.bankName
            : bankInfo?.bankCode || 'MBBank (MB)';
          const transferContent = intent.transferContent?.trim() || order.orderCode;
          const primaryQr = intent.sepayQrImageUrl || intent.vietQrImageUrl || null;
          const fallbackQr =
            intent.sepayQrImageUrl &&
            intent.vietQrImageUrl &&
            intent.vietQrImageUrl !== intent.sepayQrImageUrl
              ? intent.vietQrImageUrl
              : null;
          const activeQr =
            sepayQrStage === 0 ? primaryQr : sepayQrStage === 1 ? fallbackQr : null;
          const canDevSimulate =
            allowPaymentSimulation &&
            process.env.NODE_ENV !== 'production' &&
            process.env.NEXT_PUBLIC_PAYMENT_MODE !== 'live' &&
            !isSePayLive;

          return (
            <section
              data-testid="order-sepay-payment-card"
              className="mt-6 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-6 shadow-none"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E5E3] pb-4">
                <div>
                  <p className="eyebrow text-[#666660]">
                    Chờ thanh toán · VietQR SePay Tự động
                  </p>
                  <h2 className="mt-1 text-xl font-semibold tracking-tight text-[#111111]">
                    Quét mã QR hoặc chuyển khoản để xác nhận đơn #{order.orderCode}
                  </h2>
                </div>
                <span
                  className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-none border px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] ${
                    isSePayLive
                      ? 'border-[#15803D]/35 bg-[#F0FDF4] text-[#15803D]'
                      : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111]'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      isSePayLive ? 'bg-[#15803D]' : 'bg-[#111111]'
                    }`}
                  />
                  {isSePayLive ? 'SePay Live Tự Động' : 'SePay · VietQR Sandbox'}
                </span>
              </div>

              <div className="mt-5 grid items-center gap-6 md:grid-cols-[200px_1fr]">
                <div className="mx-auto flex w-full max-w-[200px] flex-col items-center rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-3.5">
                  {activeQr ? (
                    <img
                      src={activeQr}
                      alt={`Mã VietQR SePay đơn #${order.orderCode}`}
                      onError={() => {
                        setSepayQrStage((prev) =>
                          prev === 0 && fallbackQr ? 1 : 2,
                        );
                      }}
                      className="aspect-square w-full rounded-none object-contain"
                    />
                  ) : (
                    <div className="flex aspect-square w-full flex-col items-center justify-center rounded-none border border-dashed border-[#D4D4D0] bg-[#F6F6F5] p-3 text-center">
                      <span className="text-base font-semibold text-[#111111]">
                        VietQR · SePay
                      </span>
                      <span className="mt-1 font-mono text-[10px] break-all text-[#666660]">
                        {transferContent}
                      </span>
                    </div>
                  )}
                </div>

                <div className="space-y-3 text-xs">
                  <div className="grid gap-2.5 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4 sm:grid-cols-2">
                    <div>
                      <span className="text-[10px] uppercase tracking-[0.12em] text-[#666660]">
                        Ngân hàng
                      </span>
                      <p className="mt-0.5 font-semibold text-[#111111]">{bankLabel}</p>
                    </div>
                    {bankInfo?.accountNo ? (
                      <div>
                        <span className="text-[10px] uppercase tracking-[0.12em] text-[#666660]">
                          Số tài khoản
                        </span>
                        <div className="mt-0.5 flex items-center gap-2">
                          <code className="whitespace-nowrap font-mono font-semibold tabular-nums text-[#111111]">
                            {bankInfo.accountNo}
                          </code>
                          <button
                            type="button"
                            onClick={() =>
                              void handleCopySePayField('accountNo', bankInfo.accountNo)
                            }
                            className="text-[10px] font-semibold text-[#111111] underline"
                          >
                            {sepayCopiedKey === 'accountNo' ? 'Đã chép' : 'Chép'}
                          </button>
                        </div>
                      </div>
                    ) : null}
                    {bankInfo?.accountName ? (
                      <div>
                        <span className="text-[10px] uppercase tracking-[0.12em] text-[#666660]">
                          Chủ tài khoản
                        </span>
                        <p className="mt-0.5 font-semibold uppercase text-[#111111]">
                          {bankInfo.accountName}
                        </p>
                      </div>
                    ) : null}
                    <div>
                      <span className="text-[10px] uppercase tracking-[0.12em] text-[#666660]">
                        Số tiền cần chuyển
                      </span>
                      <p className="mt-0.5 whitespace-nowrap font-mono text-lg font-bold tabular-nums text-[#111111]">
                        {FORMAT_VND(order.totalAmountVnd)}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2.5">
                    <div>
                      <span className="block text-[10px] font-semibold uppercase tracking-[0.12em] text-[#666660]">
                        Nội dung chuyển khoản (giữ chính xác)
                      </span>
                      <code className="mt-0.5 inline-block rounded bg-[#F6F6F5] px-2 py-0.5 font-mono text-xs font-semibold text-[#111111]">
                        {transferContent}
                      </code>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopySePayField('content', transferContent)
                      }
                      className="whitespace-nowrap rounded-none bg-[#1C2024] px-3 py-1.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                    >
                      {sepayCopiedKey === 'content' ? 'Đã chép' : 'Sao chép nội dung'}
                    </button>
                  </div>

                  {sepayNotice ? (
                    <p
                      role="status"
                      className={`rounded-none border px-3 py-2 text-xs ${
                        sepayNotice.kind === 'success'
                          ? 'border-[#15803D]/35 bg-[#F0FDF4] text-[#15803D]'
                          : sepayNotice.kind === 'warning'
                            ? 'border-[#C81E1E]/30 bg-[#FEF2F2] text-[#C81E1E]'
                            : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111]'
                      }`}
                    >
                      {sepayNotice.text}
                    </p>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2.5 pt-1">
                    <button
                      type="button"
                      data-testid="order-sepay-check-btn"
                      disabled={checkingSePay}
                      onClick={() => void handleCheckSePayOrderStatus()}
                      className="whitespace-nowrap rounded-none bg-[#1C2024] px-4 py-2 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:opacity-50"
                    >
                      {checkingSePay
                        ? 'Đang kiểm tra SePay...'
                        : 'Kiểm tra thanh toán SePay'}
                    </button>

                    {canDevSimulate ? (
                      <button
                        type="button"
                        data-testid="order-sepay-simulate-btn"
                        disabled={simulatingSePay}
                        onClick={() => void handleSimulateSePayOrder()}
                        className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-2 text-[11px] font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5] disabled:opacity-50"
                      >
                        {simulatingSePay
                          ? 'Đang giả lập...'
                          : 'Giả lập chuyển khoản SePay (Dev)'}
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            </section>
          );
        })()
      ) : null}

      {/* Minimalist 6-Step Order Timeline */}
      <section className="mt-8 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6 shadow-none">
        <p className="eyebrow text-[#666660]">Hành trình đơn hàng</p>
        <ol className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
          {ORDER_TIMELINE_STEPS.map((step, idx) => {
            const reached = activeTimelineIdx >= idx && activeTimelineIdx >= 0;
            const current = activeTimelineIdx === idx;
            return (
              <li
                key={step.status}
                className={`rounded-none border p-3.5 transition-all ${
                  current
                    ? 'border-[#111111] bg-[#111111] text-[#FFFFFF] shadow-none'
                    : reached
                      ? 'border-[#111111]/35 bg-[#F6F6F5] text-[#111111]'
                      : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#666660]'
                }`}
              >
                <span className="font-mono text-[10px] tracking-[0.18em] uppercase opacity-75">
                  0{idx + 1}
                </span>
                <p className="mt-1 text-sm font-semibold leading-tight">
                  {step.label}
                </p>
                <p className="mt-1 text-[11px] opacity-80">
                  {getOrderTimelineStepDesc(step, order.paymentMethod)}
                </p>
              </li>
            );
          })}
        </ol>
      </section>

      {/* 365-Day Electronic Warranty & 14-Day Exchange Card */}
      {warrantyStatus ? (
        <section
          ref={warrantySectionRef}
          data-testid="order-warranty-365-card"
          className="mt-6 scroll-mt-28 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-5 sm:p-6"
        >
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="eyebrow text-[#666660]">
                  Bảo hành Điện tử TryVibe Fashion Store
                </span>
                {warrantyStatus.state === 'active' ? (
                  <span className="whitespace-nowrap rounded-none border border-[#15803D]/35 bg-[#F0FDF4] px-2.5 py-0.5 text-[11px] font-semibold tabular-nums text-[#15803D]">
                    {warrantyStatus.expiresAtIso
                      ? `Còn ${warrantyStatus.remainingWarrantyDays}/365 ngày bảo hành`
                      : 'Bảo hành 365 ngày theo SĐT'}
                  </span>
                ) : warrantyStatus.state === 'expired' ? (
                  <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-0.5 text-[11px] font-semibold text-[#666660]">
                    Đã hết hạn bảo hành 365 ngày
                  </span>
                ) : warrantyStatus.state === 'pending' ? (
                  <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-0.5 text-[11px] font-semibold text-[#111111]">
                    Tự động kích hoạt 365 ngày khi nhận hàng
                  </span>
                ) : (
                  <span className="whitespace-nowrap rounded-none border border-[#C81E1E]/30 bg-[#FEF2F2] px-2.5 py-0.5 text-[11px] font-semibold text-[#C81E1E]">
                    Không áp dụng bảo hành
                  </span>
                )}
                {warrantyStatus.state === 'active' &&
                warrantyStatus.expiresAtIso &&
                warrantyStatus.remainingExchangeDays > 0 ? (
                  <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-0.5 text-[11px] font-semibold tabular-nums text-[#111111]">
                    Còn {warrantyStatus.remainingExchangeDays}/14 ngày đổi trả
                  </span>
                ) : null}
              </div>

              <h2 className="text-lg font-semibold tracking-tight text-[#111111]">
                Bảo hành 365 ngày &amp; Đổi trả trong 14 ngày
              </h2>
              <p className="text-xs leading-relaxed text-[#666660]">
                Bảo hành 365 ngày — Hư là sửa miễn phí (bung chỉ, đứt nút, thay khóa kéo) chỉ cần
                đọc SĐT mua hàng tại mọi cửa hàng TryVibe · Đổi trả trong 14 ngày.
              </p>
            </div>

            <div className="flex shrink-0 flex-col items-start gap-2 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-3 text-xs sm:items-end">
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[#666660]">
                  SĐT bảo hành điện tử
                </p>
                <p className="mt-0.5 whitespace-nowrap font-mono font-semibold tabular-nums text-[#111111]">
                  {order.shippingAddress.phone}
                </p>
              </div>
              {warrantyStatus.expiresAtIso ? (
                <p className="whitespace-nowrap text-[11px] tabular-nums text-[#666660]">
                  Hạn bảo hành:{' '}
                  <strong className="text-[#111111]">
                    {new Date(warrantyStatus.expiresAtIso).toLocaleDateString('vi-VN')}
                  </strong>
                </p>
              ) : null}
            </div>
          </div>
        </section>
      ) : null}

      <div className="mt-8 grid items-start gap-8 lg:grid-cols-[1.35fr_0.9fr]">
        {/* LEFT: MULTI-WAREHOUSE SHIPMENTS + PACK PHOTO + ITEMIZED SNAPSHOT + RMA + FIT REVIEW */}
        <div className="min-w-0 space-y-8">
          {/* Multi-Warehouse Split Shipments Section */}
          {allShipments.length > 0 ? (
            <section
              data-testid="order-shipments-section"
              className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6 shadow-none"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="eyebrow text-[#666660]">
                    Vận đơn &amp; Hành trình Giao vận
                  </p>
                  <h2 className="mt-1 text-2xl font-semibold tracking-tight text-[#111111]">
                    {allShipments.length > 1
                      ? `Giao tách ${allShipments.length} kiện từ đa kho TryVibe Fashion Store`
                      : 'Thông tin Kiện hàng & Lịch sử Vận chuyển'}
                  </h2>
                </div>
                <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-1 font-mono text-[11px] tabular-nums text-[#111111]">
                  {allShipments.length} vận đơn
                </span>
              </div>

              <div ref={shipmentsSectionRef} className="mt-5 scroll-mt-28 space-y-4">
                {shipmentsPagination.pageItems.map((shipment, sIdx) => {
                  const globalIdx = shipmentsPagination.startItem - 1 + sIdx;
                  const carrierInfo = formatCarrierBadge(shipment.carrier);

                  return (
                    <article
                      key={shipment.id}
                      data-testid="order-shipment-card"
                      className="rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#E5E5E3] pb-3.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="whitespace-nowrap rounded-none bg-[#111111] px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] tabular-nums text-[#FFFFFF]">
                            Kiện {globalIdx + 1}/{allShipments.length}
                          </span>
                          <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-0.5 text-[11px] font-medium text-[#111111]">
                            {formatWarehouseLabel(shipment.warehouseCode)}
                          </span>
                          <span
                            className={`whitespace-nowrap rounded-none border px-2.5 py-0.5 text-[11px] font-medium ${carrierInfo.badgeClass}`}
                          >
                            {carrierInfo.label}
                          </span>
                        </div>

                        <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-1 text-[11px] font-semibold text-[#111111]">
                          {formatShipmentStatusVi(shipment.status)}
                        </span>
                      </div>

                      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[#666660]">Mã vận đơn:</span>
                          <code className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-1 font-mono font-semibold text-[#111111]">
                            {shipment.trackingCode}
                          </code>
                          <button
                            type="button"
                            onClick={() => void handleCopyTrackingCode(shipment.trackingCode)}
                            className="whitespace-nowrap text-[11px] font-semibold text-[#111111] underline underline-offset-4 hover:text-[#666660]"
                          >
                            {copiedTrackingCode === shipment.trackingCode
                              ? 'Đã sao chép'
                              : 'Sao chép'}
                          </button>
                        </div>
                        <span className="whitespace-nowrap text-[11px] tabular-nums text-[#666660]">
                          Cập nhật: {new Date(shipment.updatedAt).toLocaleString('vi-VN')}
                        </span>
                      </div>

                      <OrderShipmentSubLists
                        shipment={shipment}
                        orderItemById={orderItemById}
                        orderItemBySkuId={orderItemBySkuId}
                      />
                    </article>
                  );
                })}
              </div>
              <PaginationBar
                page={shipmentsPagination.page}
                totalPages={shipmentsPagination.totalPages}
                totalItems={shipmentsPagination.totalItems}
                pageSize={shipmentsPagination.pageSize}
                pageSizeOptions={[5, 10, 20, 50]}
                itemLabel="kiện vận đơn"
                compact
                scrollTargetRef={shipmentsSectionRef}
                ariaLabel="Phân trang danh sách vận đơn"
                onPageChange={shipmentsPagination.setPage}
                onPageSizeChange={shipmentsPagination.setPageSize}
              />
            </section>
          ) : null}

          {/* Pack Photo Showcase (when shipment.packPhotoUrl exists) */}
          {order.shipment?.packPhotoUrl ? (
            <section className="rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-6 text-[#111111]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="eyebrow text-[#666660]">
                    Kiểm định chất lượng · Trước khi xuất kho
                  </p>
                  <h2 className="mt-1 text-2xl font-semibold tracking-tight text-[#111111]">
                    Ảnh chụp hộp trang phục trước khi niêm phong
                  </h2>
                </div>
                <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-1 font-mono text-[11px] font-semibold text-[#111111]">
                  {order.shipment.trackingCode}
                </span>
              </div>

              <div className="mt-5 grid items-center gap-5 sm:grid-cols-[220px_1fr]">
                <div className="overflow-hidden rounded-none border border-[#E5E5E3] bg-[#FFFFFF]">
                  {(() => {
                    const packPhotoSrc = normalizeMediaUrl(order.shipment.packPhotoUrl);
                    return packPhotoSrc && !packPhotoFailed ? (
                      <img
                        src={packPhotoSrc}
                        alt={`Ảnh chụp hộp trang phục đơn #${order.orderCode} trước khi niêm phong`}
                        onError={() => setPackPhotoFailed(true)}
                        className="aspect-[4/3] w-full object-cover"
                      />
                    ) : (
                      <div className="flex aspect-[4/3] w-full flex-col items-center justify-center gap-1.5 bg-[#F6F6F5] px-4 text-center text-[#666660]">
                        <span className="text-lg font-bold tracking-widest text-[#111111]">
                          TV
                        </span>
                        <span className="text-[10px] uppercase tracking-[0.14em] text-[#666660]">
                          Hộp niêm phong TryVibe
                        </span>
                      </div>
                    );
                  })()}
                </div>
                <div className="min-w-0 space-y-2 text-xs text-[#666660]">
                  <p>
                    Kho xuất:{' '}
                    <strong className="text-[#111111]">
                      {formatWarehouseLabel(order.shipment.warehouseCode)}
                    </strong>
                  </p>
                  <p>
                    Đơn vị vận chuyển:{' '}
                    <strong className="text-[#111111]">
                      {formatCarrierBadge(order.shipment.carrier).label}
                    </strong>
                  </p>
                  <p>
                    Trạng thái kiện hàng:{' '}
                    <strong className="text-[#111111]">
                      {formatShipmentStatusVi(order.shipment.status)}
                    </strong>
                  </p>
                  <p className="pt-1 text-[#666660]">
                    Mỗi sản phẩm đều được là hơi, bọc giấy nến không axit và kiểm tra tem mác
                    nguyên vẹn trước khi bàn giao vận chuyển.
                  </p>
                </div>
              </div>
            </section>
          ) : null}

          {/* Itemized Snapshot with Prorated `allocatedDiscountVnd` */}
          <section
            ref={orderItemsSectionRef}
            className="scroll-mt-28 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6 shadow-none"
          >
            <p className="eyebrow text-[#666660]">
              Chi tiết sản phẩm · {order.items.length} dòng sản phẩm
            </p>
            <ul className="mt-4 divide-y divide-[#E5E5E3]">
              {orderItemsPagination.pageItems.map((item) => (
                <li
                  key={item.id}
                  className="flex min-w-0 items-start gap-4 py-4 first:pt-0 last:pb-0"
                >
                  <div className="h-24 w-16 shrink-0 overflow-hidden rounded-none border border-[#E5E5E3] bg-[#F4F4F4]">
                    {(() => {
                      const imageSrc = normalizeMediaUrl(item.imageUrl);
                      return imageSrc ? (
                        <img
                          src={imageSrc}
                          alt={item.productName}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full items-center justify-center text-xs font-semibold text-[#666660]">
                          TV
                        </div>
                      );
                    })()}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h3
                          title={item.productName}
                          className="line-clamp-2 text-sm font-semibold leading-snug text-[#111111] sm:max-w-[320px] sm:truncate sm:text-base"
                        >
                          {item.productName}
                        </h3>
                        <p className="mt-0.5 break-words text-xs text-[#666660]">
                          {item.colorName} · Size {item.sizeCode} · SKU{' '}
                          <code className="inline-block max-w-full break-words font-mono text-[11px]">
                            {item.skuCode}
                          </code>{' '}
                          · SL{' '}
                          <span className="tabular-nums">
                            {computeActiveOrderItemQty(item)}
                          </span>
                        </p>
                      </div>
                      <div className="shrink-0 text-right">
                        <p className="whitespace-nowrap font-mono text-base font-semibold tabular-nums text-[#111111]">
                          {FORMAT_VND(computeActiveOrderItemLineTotalVnd(item))}
                        </p>
                        {item.allocatedDiscountVnd > 0 ? (
                          <p className="whitespace-nowrap text-[11px] font-medium tabular-nums text-[#15803D]">
                            Phân bổ giảm giá: −{FORMAT_VND(item.allocatedDiscountVnd)}
                          </p>
                        ) : null}
                      </div>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
                      <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-0.5 tabular-nums text-[#666660]">
                        Giá trị hoàn trả thực:{' '}
                        <strong className="text-[#111111]">
                          {FORMAT_VND(item.netRefundableUnitVnd)}/chiếc
                        </strong>
                      </span>
                      {item.cancelledQty && item.cancelledQty > 0 ? (
                        <span className="whitespace-nowrap rounded-none bg-amber-100 px-2.5 py-0.5 font-medium tabular-nums text-amber-950">
                          Đã hủy một phần: {item.cancelledQty}/{item.qty}
                        </span>
                      ) : null}
                      {(() => {
                        const pol = resolveOrderItemPolicy(item);
                        if (
                          !item.isReturnable ||
                          pol.exchangePolicy === ExchangePolicy.NON_EXCHANGEABLE_HYGIENE
                        ) {
                          return (
                            <span className="rounded-none bg-amber-100 px-2.5 py-0.5 text-amber-900 sm:whitespace-nowrap">
                              {pol.exchangePolicy === ExchangePolicy.NON_EXCHANGEABLE_HYGIENE
                                ? 'Không áp dụng đổi/trả (Nước hoa / Đồ lót / Tất)'
                                : 'Không áp dụng đổi/trả'}
                            </span>
                          );
                        }
                        return (
                          <>
                            {pol.warrantyPolicy === WarrantyPolicy.WARRANTY_365D ? (
                              <span className="whitespace-nowrap rounded-none border border-[#15803D]/30 bg-[#15803D]/[0.06] px-2.5 py-0.5 font-medium text-[#15803D]">
                                BH 365 ngày
                              </span>
                            ) : null}
                            {pol.exchangePolicy ===
                            ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY ? (
                              <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-0.5 text-[#111111]">
                                Ưu đãi ≥ 20% · Đổi size 14 ngày
                              </span>
                            ) : (
                              <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-0.5 text-[#666660]">
                                Đổi trả 14 ngày
                              </span>
                            )}
                          </>
                        );
                      })()}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
            <PaginationBar
              page={orderItemsPagination.page}
              totalPages={orderItemsPagination.totalPages}
              totalItems={orderItemsPagination.totalItems}
              pageSize={orderItemsPagination.pageSize}
              pageSizeOptions={[5, 10, 20, 50]}
              itemLabel="dòng sản phẩm"
              compact
              scrollTargetRef={orderItemsSectionRef}
              ariaLabel="Phân trang sản phẩm trong đơn hàng"
              onPageChange={orderItemsPagination.setPage}
              onPageSizeChange={orderItemsPagination.setPageSize}
            />
          </section>

          {/* Stage 7: Purchase Receipt PDF (QR) & E-Invoice (VAT) Documents */}
          {isOwnerAuthenticated ||
          (accessMode === 'INLINE_LOOKUP' && inlineVerifiedContact) ? (
            <OrderTaxDocumentsSection
              mode={isOwnerAuthenticated ? 'detail' : 'lookup'}
              lookupContact={
                isOwnerAuthenticated ? undefined : inlineVerifiedContact
              }
              orderCode={order.orderCode}
              orderStatus={order.status}
              paymentMethod={order.paymentMethod}
              createdAt={order.createdAt}
              paidAt={order.paidAt}
              vatInvoiceRequested={order.vatInvoiceRequested}
              buyerVatInfo={order.buyerVatInfo ?? null}
              vatRequestDeadlineAt={order.vatRequestDeadlineAt ?? null}
              defaultBuyerName={order.shippingAddress.recipientName}
              defaultBuyerPhone={order.shippingAddress.phone}
              defaultBuyerEmail={order.customerEmail}
              defaultBuyerAddress={[
                order.shippingAddress.streetLine,
                order.shippingAddress.wardName,
                order.shippingAddress.districtName,
                order.shippingAddress.provinceName,
              ]
                .filter(Boolean)
                .join(', ')}
              fallbackItems={filterActiveReceiptFallbackItems(
                order.items,
                (it, activeQty) => ({
                  orderItemId: it.id,
                  skuCode: it.skuCode,
                  productName: it.productName,
                  colorName: it.colorName,
                  sizeCode: it.sizeCode,
                  qty: activeQty,
                  unitPriceVnd: it.unitPriceVnd,
                  allocatedDiscountVnd: it.allocatedDiscountVnd,
                  lineTotalVnd: it.unitPriceVnd * activeQty,
                }),
              )}
              orderSubtotalVnd={order.subtotalVnd}
              orderDiscountVnd={
                (order.comboDiscountVnd ?? 0) + (order.voucherDiscountVnd ?? 0)
              }
              orderShippingFeeVnd={order.shippingFeeVnd}
              refreshTrigger={taxDocsRefreshTick}
              onVatRequested={fetchOrderAndRma}
            />
          ) : (
            <section className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5 text-xs">
              <p className="eyebrow text-[#666660]">
                Biên lai điện tử &amp; Hóa đơn GTGT (VAT)
              </p>
              <p className="mt-1.5 leading-relaxed text-[#666660]">
                Chứng từ PDF/XML gốc của đơn hàng <strong className="font-mono text-[#111111]">#{order.orderCode}</strong> được bảo vệ chống truy cập trái phép. Đăng nhập tài khoản để tải trực tiếp về thiết bị.
              </p>
            </section>
          )}

          {/* Live RMA Statuses Section */}
          {rmaList.length > 0 ? (
            <section
              ref={rmaSectionRef}
              className="scroll-mt-28 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-6"
            >
              <p className="eyebrow text-[#666660]">
                Yêu cầu Đổi size / Hoàn trả ({rmaList.length})
              </p>
              <ul className="mt-4 space-y-3">
                {rmaPagination.pageItems.map((rma) => (
                  <li
                    key={rma.id}
                    className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="whitespace-nowrap font-mono font-semibold text-[#111111]">
                          #{rma.rmaCode}
                        </span>
                        <span className="text-[#D4D4D0]">·</span>
                        <span className="font-semibold text-[#111111]">
                          {RMA_TYPE_LABELS_VI[rma.type] ?? rma.type}
                        </span>
                        <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-2 py-0.5 text-[10px] text-[#111111]">
                          {rma.exchangeMode === RmaExchangeMode.INSTANT_2WAY
                            ? 'Đổi nhanh 2 chiều tại cửa'
                            : 'Tiêu chuẩn QC tại xưởng'}
                        </span>
                      </div>
                      <span className="whitespace-nowrap rounded-none bg-[#111111] px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-[#FFFFFF]">
                        {RMA_STATUS_LABELS[rma.status] ?? rma.status}
                      </span>
                    </div>
                    {rma.customerNote ? (
                      <p className="mt-2 text-[#666660]">Ghi chú: “{rma.customerNote}”</p>
                    ) : null}
                    {(() => {
                      const safeEvidenceUrls = Array.isArray(rma.evidencePhotoUrls)
                        ? rma.evidencePhotoUrls
                            .map((u) => sanitizeSafeMediaUrl(u))
                            .filter((u): u is string => u !== null)
                        : [];
                      if (safeEvidenceUrls.length === 0) return null;
                      return (
                        <div className="mt-2.5 flex flex-wrap gap-2">
                          {safeEvidenceUrls.map((photoUrl, photoIdx) => (
                            <a
                              key={`${rma.id}-ev-${photoIdx}`}
                              href={photoUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="block h-14 w-14 overflow-hidden rounded-none border border-[#E5E5E3] bg-[#F6F6F5]"
                            >
                              <img
                                src={photoUrl}
                                alt={`Ảnh minh chứng RMA #${rma.rmaCode} (${photoIdx + 1})`}
                                className="aspect-square h-full w-full object-cover"
                              />
                            </a>
                          ))}
                        </div>
                      );
                    })()}
                    {rma.refundAmountVnd != null && rma.refundAmountVnd > 0 ? (
                      <p className="mt-1.5 whitespace-nowrap font-medium tabular-nums text-[#15803D]">
                        Số tiền hoàn theo phân bổ thực tế: {FORMAT_VND(rma.refundAmountVnd)}
                      </p>
                    ) : null}
                    {rma.replacementOrderCode ? (
                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-2">
                        <span className="text-[11px] font-medium text-[#111111]">
                          Đơn đổi thay thế:{' '}
                          <code className="font-mono font-semibold text-[#111111]">
                            #{rma.replacementOrderCode}
                          </code>
                        </span>
                        <Link
                          href={`/don-hang/${encodeURIComponent(rma.replacementOrderCode)}`}
                          className="whitespace-nowrap text-[11px] font-semibold text-[#111111] underline underline-offset-4 hover:text-[#666660]"
                        >
                          Theo dõi đơn đổi →
                        </Link>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
              <PaginationBar
                page={rmaPagination.page}
                totalPages={rmaPagination.totalPages}
                totalItems={rmaPagination.totalItems}
                pageSize={rmaPagination.pageSize}
                pageSizeOptions={[5, 10, 20, 50]}
                itemLabel="yêu cầu RMA"
                compact
                scrollTargetRef={rmaSectionRef}
                ariaLabel="Phân trang yêu cầu đổi trả"
                onPageChange={rmaPagination.setPage}
                onPageSizeChange={rmaPagination.setPageSize}
              />
            </section>
          ) : null}

          {/* Verified Fit Review Form (Unlocked ONLY when DELIVERED / COMPLETED) */}
          {isDelivered && isOwnerAuthenticated ? (
            <section
              ref={reviewSectionRef}
              className="scroll-mt-28 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-6"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="eyebrow text-[#666660]">
                  Đánh giá Độ vừa Xác thực · Verified Fit Review
                </p>
                <span
                  data-testid="review-loyalty-bonus-badge"
                  className="inline-flex items-center gap-1.5 rounded-none bg-[#111111] px-3 py-1 text-[10.5px] font-semibold text-[#FFFFFF] sm:whitespace-nowrap"
                >
                  ✦ Tặng +50 điểm Loyalty (50.000₫) khi đính kèm ảnh mặc thật
                </span>
              </div>
              <h2 className="mt-1 text-2xl font-semibold tracking-tight text-[#111111]">
                Chia sẻ trải nghiệm phom dáng của bạn
              </h2>
              <p className="mt-1.5 text-xs text-[#666660]">
                Phản hồi từ đơn hàng đã giao thành công giúp cộng đồng và Cố vấn Size AI
                hiệu chỉnh chuẩn xác hơn.
              </p>

              <form onSubmit={handleSubmitVerifiedReview} className="mt-5 space-y-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="text-xs sm:col-span-2">
                    <span className="text-[#666660]">Sản phẩm đã mua</span>
                    <select
                      value={reviewItemId}
                      onChange={(e) => setReviewItemId(e.target.value)}
                      className="mt-1 w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-sm text-[#111111]"
                    >
                      {order.items.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.productName} ({item.colorName} · Size {item.sizeCode})
                        </option>
                      ))}
                    </select>
                  </label>

                  <div className="text-xs">
                    <span className="block text-[#666660]">Đánh giá sao</span>
                    <div className="mt-1.5 flex gap-1.5">
                      {[1, 2, 3, 4, 5].map((star) => (
                        <button
                          key={star}
                          type="button"
                          onClick={() => setRating(star)}
                          className={`flex h-9 w-9 items-center justify-center rounded-none border text-sm transition-colors ${
                            star <= rating
                              ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                              : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#666660] hover:border-[#111111]'
                          }`}
                        >
                          ★
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="text-xs">
                    <span className="block text-[#666660]">Cảm nhận độ vừa</span>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {[
                        { value: FitFeedback.RUNS_SMALL, label: 'Hơi chật' },
                        { value: FitFeedback.TRUE_TO_SIZE, label: 'Chuẩn size' },
                        { value: FitFeedback.RUNS_LARGE, label: 'Hơi rộng' },
                      ].map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => setFitFeedback(opt.value)}
                          className={`rounded-none border px-3 py-1.5 text-xs font-medium transition-colors ${
                            fitFeedback === opt.value
                              ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                              : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111] hover:border-[#111111]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <label className="text-xs">
                    <span className="text-[#666660]">Chiều cao của bạn (cm)</span>
                    <input
                      type="number"
                      required
                      min={120}
                      max={230}
                      value={reviewerHeightCm}
                      onChange={(e) => setReviewerHeightCm(e.target.value)}
                      className="mt-1 w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 font-mono text-sm text-[#111111]"
                    />
                  </label>

                  <label className="text-xs">
                    <span className="text-[#666660]">Cân nặng của bạn (kg)</span>
                    <input
                      type="number"
                      required
                      min={25}
                      max={200}
                      value={reviewerWeightKg}
                      onChange={(e) => setReviewerWeightKg(e.target.value)}
                      className="mt-1 w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 font-mono text-sm text-[#111111]"
                    />
                  </label>
                </div>

                <label className="block text-xs">
                  <span className="text-[#666660]">Nhận xét chất liệu &amp; phom dáng</span>
                  <textarea
                    required
                    rows={3}
                    maxLength={1000}
                    value={reviewComment}
                    onChange={(e) => setReviewComment(e.target.value)}
                    placeholder="Ví dụ: Áo polo Cool Touch thoáng mát, đứng phom; mình 1m72 66kg mặc size L vừa đẹp."
                    className="mt-1 w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2.5 text-sm text-[#111111] outline-none focus:border-[#111111]"
                  />
                </label>

                {/* Photo Review Uploader (up to 3 images + optional URL attach) */}
                <div
                  data-testid="review-photo-uploader"
                  className="space-y-2.5 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="font-semibold text-[#111111]">
                        Đính kèm ảnh mặc thực tế (+50 điểm Loyalty)
                      </p>
                      <p className="mt-0.5 text-[11px] text-[#666660]">
                        Tối đa {MAX_RMA_EVIDENCE_PHOTOS} ảnh JPEG/PNG/WebP (≤ 5MB) hoặc dán đường dẫn ảnh.
                      </p>
                    </div>
                    <span className="whitespace-nowrap rounded-none bg-[#F6F6F5] px-2.5 py-0.5 font-mono text-[11px] tabular-nums text-[#111111]">
                      {reviewPhotos.length}/{MAX_RMA_EVIDENCE_PHOTOS}
                    </span>
                  </div>

                  <input
                    ref={reviewPhotoFileInputRef}
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    multiple
                    onChange={(e) => void handleSelectReviewPhotoFiles(e)}
                    data-testid="review-photo-file-input"
                    className="sr-only"
                  />

                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={
                        uploadingReviewPhoto ||
                        reviewPhotos.length >= MAX_RMA_EVIDENCE_PHOTOS
                      }
                      onClick={() => reviewPhotoFileInputRef.current?.click()}
                      data-testid="review-photo-upload-btn"
                      className="rounded-none border border-dashed border-[#D4D4D0] bg-[#F6F6F5] px-4 py-2 text-xs font-semibold text-[#111111] transition-colors hover:border-[#111111] disabled:opacity-50"
                    >
                      {uploadingReviewPhoto
                        ? 'Đang tải ảnh...'
                        : '+ Tải ảnh từ thiết bị'}
                    </button>

                    <div className="flex min-w-[200px] flex-1 gap-1.5">
                      <input
                        type="url"
                        value={reviewPhotoUrlInput}
                        onChange={(e) => setReviewPhotoUrlInput(e.target.value)}
                        placeholder="Hoặc dán URL ảnh (https://...)"
                        data-testid="review-photo-url-input"
                        className="min-w-0 flex-1 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-1.5 text-xs text-[#111111] outline-none focus:border-[#111111] focus:bg-[#FFFFFF]"
                      />
                      <button
                        type="button"
                        disabled={
                          !reviewPhotoUrlInput.trim() ||
                          reviewPhotos.length >= MAX_RMA_EVIDENCE_PHOTOS
                        }
                        onClick={handleAddReviewPhotoUrl}
                        className="rounded-none bg-[#111111] px-3 py-1.5 text-[11px] font-semibold text-[#FFFFFF] disabled:opacity-40"
                      >
                        Thêm
                      </button>
                    </div>
                  </div>

                  {reviewPhotoError ? (
                    <p role="alert" className="text-[11px] text-[#C81E1E]">
                      {reviewPhotoError}
                    </p>
                  ) : null}

                  {reviewPhotos.length > 0 ? (
                    <div className="grid grid-cols-3 gap-2.5 pt-1">
                      {reviewPhotos.map((photo, idx) => (
                        <div
                          key={`${photo.url}-${idx}`}
                          className="relative overflow-hidden rounded-none border border-[#E5E5E3] bg-[#F6F6F5]"
                        >
                          <img
                            src={photo.url}
                            alt={`Ảnh đánh giá ${idx + 1}`}
                            className="aspect-square w-full object-cover"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setReviewPhotos((prev) =>
                                prev.filter((_, i) => i !== idx),
                              )
                            }
                            aria-label={`Xóa ảnh đánh giá ${idx + 1}`}
                            className="absolute top-1.5 right-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-[#111111]/85 text-xs text-[#FFFFFF] hover:bg-[#C81E1E]"
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>

                {reviewSuccess ? (
                  <p className="rounded-none border border-[#15803D]/35 bg-[#F0FDF4] px-3.5 py-2.5 text-xs text-[#15803D]">
                    {reviewSuccess}
                  </p>
                ) : null}
                {reviewError ? (
                  <p className="rounded-none border border-[#C81E1E]/30 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#C81E1E]">
                    {reviewError}
                  </p>
                ) : null}

                <button
                  type="submit"
                  disabled={submittingReview}
                  className="rounded-none bg-[#1C2024] px-6 py-3 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:opacity-50"
                >
                  {submittingReview ? 'Đang gửi đánh giá...' : 'Gửi Đánh giá Xác thực'}
                </button>
              </form>
            </section>
          ) : isDelivered && isGuestVerifiedOrderView ? (
            <section
              ref={reviewSectionRef}
              className="scroll-mt-28 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-5 text-xs sm:p-6"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="eyebrow text-[#666660]">
                  Đánh giá Độ vừa Xác thực · Nhận Điểm Thưởng
                </p>
                <span className="inline-flex items-center gap-1.5 rounded-none bg-[#111111] px-2.5 py-1 text-[10.5px] font-semibold text-[#FFFFFF] sm:whitespace-nowrap">
                  ✦ Tặng +50 điểm Loyalty khi kèm ảnh thật
                </span>
              </div>
              <p className="mt-2 leading-relaxed text-[#666660]">
                Đơn hàng <strong className="font-mono text-[#111111]">#{order.orderCode}</strong> đã giao thành công. Vui lòng đăng nhập tài khoản để gửi đánh giá độ vừa và cộng điểm thưởng ngay vào Ví Loyalty của bạn.
              </p>
              <Link
                href={`/dang-nhap?returnTo=${encodeURIComponent(buildEmailOrderLoginReturnPath(order.orderCode, 'review', null))}`}
                className="mt-4 inline-flex items-center justify-center rounded-none bg-[#1C2024] px-5 py-2.5 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Đăng nhập để Viết đánh giá nhận điểm →
              </Link>
            </section>
          ) : null}
        </div>

        {/* RIGHT: PAYMENT BREAKDOWN + ADDRESS + GIFT CARD */}
        <aside className="min-w-0 space-y-6">
          <div className="rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-6">
            <p className="eyebrow text-[#666660]">Tổng kết thanh toán</p>
            <div className="mt-4 space-y-2 text-xs text-[#666660]">
              <div className="flex justify-between gap-2">
                <span>Tạm tính</span>
                <span className="whitespace-nowrap font-mono tabular-nums text-[#111111]">
                  {FORMAT_VND(order.subtotalVnd)}
                </span>
              </div>
              {order.comboDiscountVnd > 0 ? (
                <div className="flex justify-between gap-2 font-medium text-[#15803D]">
                  <span>Ưu đãi Combo Set</span>
                  <span className="whitespace-nowrap font-mono tabular-nums">
                    −{FORMAT_VND(order.comboDiscountVnd)}
                  </span>
                </div>
              ) : null}
              {order.voucherDiscountVnd > 0 ? (
                <div className="flex justify-between gap-2 font-medium text-[#15803D]">
                  <span>Mã ưu đãi ({order.voucherCode})</span>
                  <span className="whitespace-nowrap font-mono tabular-nums">
                    −{FORMAT_VND(order.voucherDiscountVnd)}
                  </span>
                </div>
              ) : null}
              {order.loyaltyDiscountVnd && order.loyaltyDiscountVnd > 0 ? (
                <div className="flex justify-between gap-2 font-medium text-[#15803D]">
                  <span>
                    Đổi điểm Loyalty
                    {order.loyaltyPointsUsed ? ` (${order.loyaltyPointsUsed} điểm)` : ''}
                  </span>
                  <span className="whitespace-nowrap font-mono tabular-nums">
                    −{FORMAT_VND(order.loyaltyDiscountVnd)}
                  </span>
                </div>
              ) : null}
              {order.shippingDiscountVnd && order.shippingDiscountVnd > 0 ? (
                <div className="flex justify-between gap-2 font-medium text-[#15803D]">
                  <span>
                    Ưu đãi vận chuyển
                    {order.shippingPromoCode ? ` (${order.shippingPromoCode})` : ''}
                  </span>
                  <span className="whitespace-nowrap font-mono tabular-nums">
                    −{FORMAT_VND(order.shippingDiscountVnd)}
                  </span>
                </div>
              ) : null}
              <div className="flex justify-between gap-2">
                <span>Đóng gói Signature</span>
                <span className="whitespace-nowrap font-mono tabular-nums text-[#111111]">
                  {order.packagingPriceVnd > 0
                    ? `+${FORMAT_VND(order.packagingPriceVnd)}`
                    : 'Miễn phí'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span>Phí giao vận</span>
                <span className="whitespace-nowrap font-mono tabular-nums text-[#111111]">
                  {order.shippingFeeVnd > 0
                    ? `+${FORMAT_VND(order.shippingFeeVnd)}`
                    : 'Miễn phí'}
                </span>
              </div>
            </div>

            <div className="mt-4 flex items-baseline justify-between border-t border-[#E5E5E3] pt-4">
              <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
                Tổng cộng
              </span>
              <b className="whitespace-nowrap font-mono text-2xl font-bold tabular-nums text-[#111111]">
                {FORMAT_VND(order.totalAmountVnd)}
              </b>
            </div>
          </div>

          <div className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5 text-xs">
            <p className="eyebrow text-[#666660]">Thông tin giao nhận</p>
            <p className="mt-2 font-semibold text-[#111111]">
              {order.shippingAddress.recipientName} ·{' '}
              <span className="whitespace-nowrap font-mono tabular-nums">
                {order.shippingAddress.phone}
              </span>
            </p>
            <p className="mt-1 text-[#666660]">
              {[
                order.shippingAddress.streetLine,
                order.shippingAddress.wardName,
                order.shippingAddress.districtName,
                order.shippingAddress.provinceName,
              ]
                .filter(Boolean)
                .join(', ')}
            </p>
            {order.deliveryDate || order.deliverySlot ? (
              <p className="mt-2 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-1.5 text-[#111111]">
                Hẹn giao 2 giờ: {order.deliveryDate} · {order.deliverySlot}
              </p>
            ) : null}
          </div>

          {order.giftNote ? (
            <div className="py-2">
              <p className="mb-3 text-center text-[10px] font-semibold uppercase tracking-[0.18em] text-[#666660]">
                Thiệp viết tay đi kèm đơn hàng
              </p>
              <GiftCardPreview note={order.giftNote} visible inline />
            </div>
          ) : null}
        </aside>
      </div>

      {/* 1-CLICK SIZE EXCHANGE / RETURN RMA MODAL */}
      {rmaModalOpen ? (
        <div
          className="fixed inset-0 z-[92] flex items-center justify-center bg-[#111111]/70 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="rmaModalTitle"
          onClick={(e) => {
            if (e.target === e.currentTarget) setRmaModalOpen(false);
          }}
        >
          <div
            className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6 text-[#111111] shadow-2xl sm:p-8"
            data-lenis-prevent=""
          >
            <div className="flex items-start justify-between gap-3 border-b border-[#E5E5E3] pb-4">
              <div>
                <p className="eyebrow text-[#666660]">Hậu mãi 1 chạm · Đổi Size / Hoàn Trả</p>
                <h2 id="rmaModalTitle" className="mt-1 text-2xl font-semibold tracking-tight text-[#111111]">
                  Tạo yêu cầu RMA đơn <span className="font-mono">#{order.orderCode}</span>
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setRmaModalOpen(false)}
                aria-label="Đóng cửa sổ đổi trả"
                className="flex h-9 w-9 items-center justify-center rounded-none border border-[#E5E5E3] text-lg text-[#666660] transition-colors hover:border-[#111111] hover:text-[#111111]"
              >
                ×
              </button>
            </div>

            <form onSubmit={handleSubmitRma} className="mt-5 space-y-4">
              <label className="block text-xs">
                <span className="text-[#666660]">
                  Chọn sản phẩm cần đổi / trả hoặc bảo hành 365 ngày
                </span>
                <select
                  value={rmaItemId}
                  onChange={(e) => {
                    setRmaItemId(e.target.value);
                    setRmaModalError(null);
                  }}
                  className="mt-1 w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-sm text-[#111111]"
                >
                  {order.items.map((item) => {
                    const pol = resolveOrderItemPolicy(item);
                    const itemWarrantyAllowed =
                      hasActiveOrderWarranty365 &&
                      pol.warrantyPolicy !== WarrantyPolicy.NONE;
                    const locked =
                      pol.exchangePolicy === ExchangePolicy.NON_EXCHANGEABLE_HYGIENE ||
                      (!item.isReturnable && !itemWarrantyAllowed);
                    return (
                      <option key={item.id} value={item.id} disabled={locked}>
                        {item.productName} — Size {item.sizeCode} · {item.colorName}{' '}
                        {pol.exchangePolicy === ExchangePolicy.NON_EXCHANGEABLE_HYGIENE
                          ? '(Không đổi/trả — Nước hoa / Đồ lót / Tất)'
                          : !isWithin14DayExchangeWindow && itemWarrantyAllowed
                            ? '(Đang trong hạn Bảo hành 365 ngày)'
                            : !item.isReturnable && !itemWarrantyAllowed
                              ? '(Không hỗ trợ đổi/trả)'
                              : pol.exchangePolicy ===
                                  ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY
                                ? '(Ưu đãi ≥ 20%: Đổi size 14 ngày · BH 365 ngày)'
                                : ''}
                      </option>
                    );
                  })}
                </select>
              </label>

              {!isWithin14DayExchangeWindow && isSelectedWarrantyEligible ? (
                <p
                  role="status"
                  data-testid="rma-warranty-365-window-notice"
                  className="rounded-none border border-[#15803D]/35 bg-[#F0FDF4] px-3.5 py-2 text-xs text-[#15803D]"
                >
                  Đơn hàng đã qua 14 ngày đổi trả nhưng vẫn còn{' '}
                  <strong>
                    {warrantyStatus?.remainingWarrantyDays ?? 365}/365 ngày Bảo hành sửa
                    chữa miễn phí
                  </strong>{' '}
                  (đường may, khóa kéo, cúc, keo đế).
                </p>
              ) : isSelectedPromoSizeOnly ? (
                <p
                  role="status"
                  data-testid="rma-promo-size-only-notice"
                  className="rounded-none border border-[#1C2024]/30 bg-[#F6F6F5] px-3.5 py-2 text-xs text-[#111111]"
                >
                  Sản phẩm ưu đãi ≥ 20%: Hỗ trợ <strong>đổi kích cỡ trong 14 ngày</strong>{' '}
                  trên cùng mẫu/màu và <strong>Bảo hành sửa chữa 365 ngày</strong>.
                </p>
              ) : null}

              <div className="grid gap-2.5 sm:grid-cols-2">
                {[
                  {
                    value: RmaType.SIZE_EXCHANGE,
                    label: 'Đổi kích cỡ (14 ngày)',
                    sub: 'Đổi sang cỡ vừa hơn trên cùng mẫu',
                    testId: 'rma-type-size-exchange',
                  },
                  {
                    value: RmaType.COLOR_EXCHANGE,
                    label: 'Đổi màu sắc (14 ngày)',
                    sub: 'Đổi sang tông màu khác còn tồn kho',
                    testId: 'rma-type-color-exchange',
                  },
                  {
                    value: RmaType.RETURN_REFUND,
                    label: 'Trả & Hoàn tiền (14 ngày)',
                    sub: 'Kiểm định QC tem mác & hoàn tiền nhanh',
                    testId: 'rma-type-return-refund',
                  },
                  {
                    value: RmaType.WARRANTY_REPAIR,
                    label: 'Bảo hành sửa chữa 365 ngày',
                    sub: 'Miễn phí sửa đường may, khóa kéo, cúc',
                    testId: 'rma-type-warranty-repair',
                  },
                ].map((opt) => {
                  const isWarrantyOpt = opt.value === RmaType.WARRANTY_REPAIR;
                  const lockedByWindow = isWarrantyOpt
                    ? !isSelectedWarrantyEligible
                    : !isWithin14DayExchangeWindow || !selectedRmaItem?.isReturnable;
                  const lockedByPromo =
                    !isWarrantyOpt &&
                    isSelectedPromoSizeOnly &&
                    opt.value !== RmaType.SIZE_EXCHANGE;
                  const disabled =
                    lockedByWindow || lockedByPromo || isSelectedHygieneLocked;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      data-testid={opt.testId}
                      disabled={disabled}
                      onClick={() => {
                        if (disabled) return;
                        setRmaType(opt.value);
                        if (isWarrantyOpt) {
                          setRmaExchangeMode(RmaExchangeMode.STANDARD_QC);
                          setRmaReason(RmaReasonCode.LOI_SAN_XUAT);
                        }
                        setRmaModalError(null);
                      }}
                      className={`rounded-none border p-3 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                        rmaType === opt.value
                          ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                          : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111] hover:border-[#111111]'
                      }`}
                    >
                      <p className="font-semibold">{opt.label}</p>
                      <p className="mt-0.5 text-[11px] opacity-80">{opt.sub}</p>
                    </button>
                  );
                })}
              </div>

              {needsTargetSku ? (
                <div className="space-y-2 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-4 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="rmaTargetSkuSelect"
                      className="font-semibold text-[#111111]"
                    >
                      Chọn size / màu muốn đổi{' '}
                      <span className="text-[#C81E1E]" aria-hidden="true">
                        *
                      </span>
                    </label>
                    {selectedRmaItem ? (
                      <span className="text-[11px] whitespace-nowrap text-[#666660]">
                        Đang giữ: Size {selectedRmaItem.sizeCode} ·{' '}
                        {selectedRmaItem.colorName}
                      </span>
                    ) : null}
                  </div>

                  {loadingExchangeSkus ? (
                    <div
                      role="status"
                      className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2.5 text-xs text-[#666660]"
                    >
                      Đang tải danh sách size / màu tồn kho thực tế từ hệ thống...
                    </div>
                  ) : exchangeSkuError ? (
                    <div
                      role="alert"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-none border border-[#C81E1E]/30 bg-[#FEF2F2] px-3 py-2.5 text-[11px] text-[#C81E1E]"
                    >
                      <span className="min-w-0 flex-1">{exchangeSkuError}</span>
                      <button
                        type="button"
                        onClick={() => {
                          if (selectedRmaItem) {
                            exchangeSkuCacheRef.current.delete(
                              `${selectedRmaItem.productId}:${selectedRmaItem.skuId}`,
                            );
                          }
                          setExchangeSkuReloadNonce((n) => n + 1);
                        }}
                        className="shrink-0 rounded-none border border-[#C81E1E]/40 bg-[#FFFFFF] px-3 py-1 text-[11px] font-semibold whitespace-nowrap text-[#C81E1E] transition-colors hover:bg-[#C81E1E] hover:text-[#FFFFFF]"
                      >
                        Thử tải lại
                      </button>
                    </div>
                  ) : (
                    <>
                      <select
                        id="rmaTargetSkuSelect"
                        data-testid="rma-target-sku-select"
                        aria-required="true"
                        value={rmaTargetSkuId}
                        onChange={(e) => {
                          setRmaTargetSkuId(e.target.value);
                          setRmaModalError(null);
                        }}
                        disabled={eligibleExchangeSkus.length === 0}
                        className="w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2.5 text-sm text-[#111111] outline-none focus:border-[#111111] disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <option value="">
                          {eligibleExchangeSkus.length === 0
                            ? '-- Không có phiên bản thay thế khả dụng --'
                            : '-- Chọn size / màu muốn đổi --'}
                        </option>
                        {eligibleExchangeSkus.map((sku) => (
                          <option
                            key={sku.id}
                            value={sku.id}
                            disabled={!sku.inStock}
                          >
                            {formatExchangeSkuOptionLabel(sku)}
                          </option>
                        ))}
                      </select>

                      {selectedTargetSku ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-[11px]">
                          <span className="font-semibold text-[#111111]">
                            Size {selectedTargetSku.sizeName} ·{' '}
                            {selectedTargetSku.colorName} ·{' '}
                            <span className="font-mono text-[#666660]">
                              {selectedTargetSku.skuCode}
                            </span>
                          </span>
                          <div className="flex items-center gap-2 whitespace-nowrap tabular-nums">
                            <span className="rounded-none bg-[#F0FDF4] px-2 py-0.5 font-semibold text-[#15803D]">
                              {formatExchangeStockVi(selectedTargetSku)}
                            </span>
                            <span className="rounded-none bg-[#F6F6F5] px-2 py-0.5 font-semibold text-[#111111]">
                              {formatExchangePriceDiffVi(
                                selectedTargetSku.priceDiffVnd,
                              )}
                            </span>
                          </div>
                        </div>
                      ) : null}

                      {eligibleExchangeSkus.length > 0 &&
                      !eligibleExchangeSkus[0].matchesStrictPreference ? (
                        <p className="text-[11px] text-[#666660]">
                          {rmaType === RmaType.SIZE_EXCHANGE
                            ? 'Màu hiện tại chưa còn kích cỡ khác — hiển thị các phiên bản khác cùng thiết kế.'
                            : 'Thiết kế này hiện chỉ có một tông màu — hiển thị các kích cỡ khác cùng thiết kế.'}
                        </p>
                      ) : null}

                      {!hasInStockExchangeSku ? (
                        <p
                          role="alert"
                          className="rounded-none border border-amber-300 bg-amber-50 px-3 py-2 text-[11px] text-amber-950"
                        >
                          Hiện tại không còn phiên bản size / màu nào khác còn hàng để
                          đổi. Bạn có thể chọn <strong>Trả &amp; Hoàn tiền</strong> để
                          được xử lý hoàn tiền nhanh.
                        </p>
                      ) : !hasValidTargetSku ? (
                        <p className="text-[11px] text-[#C81E1E]">
                          Vui lòng chọn phiên bản size / màu còn hàng muốn đổi để kích
                          hoạt nút gửi yêu cầu.
                        </p>
                      ) : null}
                    </>
                  )}
                </div>
              ) : null}

              {rmaType === RmaType.WARRANTY_REPAIR ? (
                <p className="rounded-none border border-[#15803D]/30 bg-[#F0FDF4] px-3.5 py-2.5 text-xs text-[#15803D]">
                  <strong>Quy trình Bảo hành 365 ngày (STANDARD_QC):</strong> Xưởng TryVibe
                  tiếp nhận sửa chữa miễn phí đường may, khóa kéo, cúc, keo đế và giao hoàn
                  tận tay bạn (không trừ tồn kho mới).
                </p>
              ) : rmaType !== RmaType.RETURN_REFUND ? (
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => setRmaExchangeMode(RmaExchangeMode.INSTANT_2WAY)}
                    className={`rounded-none border p-3 text-left text-xs transition-colors ${
                      rmaExchangeMode === RmaExchangeMode.INSTANT_2WAY
                        ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                        : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111] hover:border-[#111111]'
                    }`}
                  >
                    <p className="font-semibold">Đổi nhanh 2 chiều tại cửa</p>
                    <p className="mt-0.5 text-[11px] opacity-75">
                      INSTANT_2WAY · Shipper giao cỡ mới &amp; thu lại cỡ cũ cùng lúc
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => setRmaExchangeMode(RmaExchangeMode.STANDARD_QC)}
                    className={`rounded-none border p-3 text-left text-xs transition-colors ${
                      rmaExchangeMode === RmaExchangeMode.STANDARD_QC
                        ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                        : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111] hover:border-[#111111]'
                    }`}
                  >
                    <p className="font-semibold">Tiêu chuẩn QC tại xưởng</p>
                    <p className="mt-0.5 text-[11px] opacity-75">
                      STANDARD_QC · Kiểm định 3 tiêu chí tem/mác/vết bẩn trước khi đổi
                    </p>
                  </button>
                </div>
              ) : null}

              <label className="block text-xs">
                <span className="text-[#666660]">Lý do đổi / trả</span>
                <select
                  value={rmaReason}
                  onChange={(e) => setRmaReason(e.target.value as RmaReasonCode)}
                  className="mt-1 w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-sm text-[#111111]"
                >
                  {RMA_REASON_OPTIONS.map((r) => (
                    <option key={r.value} value={r.value}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block text-xs">
                <div className="flex items-center justify-between text-[#666660]">
                  <span>Ghi chú chi tiết cho xưởng</span>
                  <span className="font-mono text-[11px] tabular-nums text-[#666660]">
                    {rmaNote.length}/{RMA_CUSTOMER_NOTE_MAX_LEN}
                  </span>
                </div>
                <textarea
                  rows={3}
                  maxLength={RMA_CUSTOMER_NOTE_MAX_LEN}
                  value={rmaNote}
                  onChange={(e) =>
                    setRmaNote(e.target.value.slice(0, RMA_CUSTOMER_NOTE_MAX_LEN))
                  }
                  placeholder="Mô tả cỡ muốn đổi hoặc tình trạng sản phẩm (tối đa 300 ký tự)..."
                  className="mt-1 w-full resize-none rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2.5 text-sm text-[#111111] outline-none focus:border-[#111111]"
                />
              </label>

              {/* Multi-photo RMA Evidence Uploader (max 3 images, JPEG/PNG/WebP <= 5MB) */}
              <div className="space-y-2.5 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-semibold text-[#111111]">
                      Ảnh minh chứng sản phẩm (tùy chọn)
                    </p>
                    <p className="mt-0.5 text-[11px] text-[#666660]">
                      Tối đa {MAX_RMA_EVIDENCE_PHOTOS} ảnh · Định dạng JPEG, PNG hoặc WebP
                      (≤ 5MB/ảnh)
                    </p>
                  </div>
                  <span className="whitespace-nowrap rounded-none bg-[#FFFFFF] px-2.5 py-0.5 font-mono text-[11px] tabular-nums text-[#111111]">
                    {rmaEvidencePhotos.length}/{MAX_RMA_EVIDENCE_PHOTOS}
                  </span>
                </div>

                <input
                  ref={rmaFileInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  multiple
                  onChange={(e) => void handleSelectRmaEvidenceFiles(e)}
                  data-testid="rma-evidence-file-input"
                  className="sr-only"
                />

                <button
                  type="button"
                  disabled={
                    uploadingEvidence ||
                    rmaEvidencePhotos.length >= MAX_RMA_EVIDENCE_PHOTOS
                  }
                  onClick={() => rmaFileInputRef.current?.click()}
                  data-testid="rma-evidence-upload-btn"
                  className="w-full rounded-none border border-dashed border-[#D4D4D0] bg-[#FFFFFF] px-4 py-3 text-center text-xs font-semibold text-[#111111] transition-colors hover:border-[#111111] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {uploadingEvidence
                    ? 'Đang tải ảnh minh chứng lên hệ thống...'
                    : rmaEvidencePhotos.length >= MAX_RMA_EVIDENCE_PHOTOS
                      ? 'Đã đạt tối đa 3 ảnh minh chứng'
                      : '+ Chọn ảnh minh chứng từ thiết bị'}
                </button>

                {rmaUploadError ? (
                  <p
                    role="alert"
                    data-testid="rma-evidence-upload-error"
                    className="rounded-none border border-[#C81E1E]/30 bg-[#FEF2F2] px-3 py-2 text-[11px] text-[#C81E1E]"
                  >
                    {rmaUploadError}
                  </p>
                ) : null}

                {rmaEvidencePhotos.length > 0 ? (
                  <div
                    data-testid="rma-evidence-thumbnails"
                    className="grid grid-cols-3 gap-2.5 pt-1"
                  >
                    {rmaEvidencePhotos.map((photo, idx) => (
                      <div
                        key={`${photo.url}-${idx}`}
                        className="group relative overflow-hidden rounded-none border border-[#E5E5E3] bg-[#FFFFFF]"
                      >
                        <img
                          src={photo.url}
                          alt={`Ảnh minh chứng ${idx + 1}: ${photo.fileName}`}
                          className="aspect-square w-full object-cover"
                        />
                        <button
                          type="button"
                          onClick={() => handleRemoveRmaEvidence(photo.url)}
                          aria-label={`Xóa ảnh ${photo.fileName}`}
                          className="absolute top-1.5 right-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-[#111111]/85 text-xs text-[#FFFFFF] transition-colors hover:bg-[#C81E1E]"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>

              {rmaModalError ? (
                <p
                  role="alert"
                  data-testid="rma-submit-error"
                  className="rounded-none border border-[#C81E1E]/30 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#C81E1E]"
                >
                  {rmaModalError}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
                {needsTargetSku && !loadingExchangeSkus && !hasValidTargetSku ? (
                  <span className="mr-auto text-[11px] text-[#666660]">
                    Cần chọn size / màu muốn đổi còn hàng trước khi gửi.
                  </span>
                ) : null}
                <button
                  type="button"
                  onClick={() => setRmaModalOpen(false)}
                  className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-5 py-2.5 text-xs font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={isRmaSubmitDisabled}
                  data-testid="rma-submit-btn"
                  className="rounded-none bg-[#1C2024] px-6 py-2.5 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {submittingRma
                    ? 'Đang gửi yêu cầu...'
                    : uploadingEvidence
                      ? 'Đang tải ảnh...'
                      : loadingExchangeSkus && needsTargetSku
                        ? 'Đang tải phiên bản...'
                        : 'Gửi yêu cầu RMA'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
