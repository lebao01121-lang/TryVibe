'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Socket } from 'socket.io-client';
import {
  OrderStatus,
  RMA_CUSTOMER_NOTE_MAX_LEN,
  RmaExchangeMode,
  RmaReasonCode,
  RmaStatus,
  RmaType,
  type PublicOrderLookupResponse,
  type RmaRequestDTO,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { apiFetch, getStoredSession, subscribeSession } from '@/lib/api-client';
import { FORMAT_VND } from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';
import { createStorefrontSocket } from '@/lib/realtime';
import {
  buildCreateRmaPayload,
  RMA_TYPE_LABELS_VI,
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
  ORDER_STATUS_LABELS_VI,
  ORDER_TIMELINE_STEPS,
  sanitizeCustomerTrackingTextVi,
} from './shipment-helpers';
import {
  computeWarranty365Status,
  OrderTaxDocumentsSection,
} from './OrderTaxDocumentsSection';

export interface OrderLookupClientProps {
  initialOrderCode?: string;
  initialContact?: string;
}

type LookupShipmentDto = PublicOrderLookupResponse['shipments'][number];
type LookupItemWithOptionalIds = PublicOrderLookupResponse['items'][number] & {
  id?: string;
  orderItemId?: string;
  skuId?: string;
  isReturnable?: boolean;
};
interface PublicLookupRmaSummary {
  id?: string;
  rmaCode: string;
  type?: RmaType | string;
  rmaType?: RmaType | string;
  status: RmaStatus | string;
  exchangeMode?: RmaExchangeMode | string;
  returnTrackingNumber?: string | null;
  returnTrackingCode?: string | null;
  replacementOrderCode?: string | null;
  customerNote?: string | null;
  createdAt?: string;
  updatedAt?: string;
}
type ExtendedPublicOrderLookupResponse = Omit<PublicOrderLookupResponse, 'items'> & {
  items: LookupItemWithOptionalIds[];
  rmas?: PublicLookupRmaSummary[];
};

const LOOKUP_RMA_STATUS_LABELS_VI: Record<string, string> = {
  [RmaStatus.RMA_REQUESTED]: 'Đã tiếp nhận yêu cầu',
  [RmaStatus.RMA_APPROVED]: 'Đã phê duyệt đổi/trả',
  [RmaStatus.RMA_REJECTED]: 'Từ chối yêu cầu',
  [RmaStatus.EXCHANGE_RESERVED]: 'Đã giữ sẵn size đổi',
  [RmaStatus.INSTANT_2WAY_DISPATCHED]: 'Đang giao đổi 2 chiều',
  [RmaStatus.RETURN_IN_TRANSIT]: 'Đang gửi về xưởng / Đang sửa bảo hành',
  [RmaStatus.QC_INSPECTING]: 'Xưởng đang kiểm định / bảo hành',
  [RmaStatus.QC_PASSED]: 'Đạt chuẩn kiểm định QC',
  [RmaStatus.QC_FAILED]: 'Không đạt kiểm định QC',
  [RmaStatus.EXCHANGE_SHIPPED]: 'Đã giao hoàn sản phẩm',
  [RmaStatus.REFUND_PROCESSING]: 'Đang xử lý hoàn tiền',
  [RmaStatus.RMA_COMPLETED]: 'Hoàn tất hậu mãi',
  REPAIRING: 'Xưởng đang sửa chữa bảo hành',
};

function LookupShipmentSubLists({ shipment }: { shipment: LookupShipmentDto }) {
  const shipmentItems = useMemo(
    () => (Array.isArray(shipment.items) ? shipment.items : []),
    [shipment.items],
  );
  const trackingEvents = useMemo(
    () => (Array.isArray(shipment.trackingEvents) ? shipment.trackingEvents : []),
    [shipment.trackingEvents],
  );
  const cartonItemsPagination = usePagination(shipmentItems, {
    initialPageSize: 5,
    resetDeps: [shipment.id],
  });
  const trackingEventsPagination = usePagination(trackingEvents, {
    initialPageSize: 5,
    resetDeps: [shipment.id, trackingEvents.length],
  });

  return (
    <>
      {shipmentItems.length > 0 ? (
        <div className="mt-3.5 rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] p-3">
          <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
            Sản phẩm trong kiện hàng này
          </p>
          <ul className="mt-2 space-y-1.5 text-xs text-[#111111]">
            {cartonItemsPagination.pageItems.map((sItem, itemIdx) => (
              <li
                key={`${shipment.id}-item-${cartonItemsPagination.startItem + itemIdx}`}
                className="flex min-w-0 items-center justify-between gap-2"
              >
                <span
                  title={sItem.productName}
                  className="min-w-0 max-w-full flex-1 truncate sm:max-w-[360px]"
                >
                  {sItem.productName}
                  {sItem.sizeCode ? ` · Size ${sItem.sizeCode}` : ''}
                </span>
                <span className="whitespace-nowrap font-mono text-[11px] font-semibold tabular-nums text-[#111111]">
                  ×{sItem.qty}
                </span>
              </li>
            ))}
          </ul>
          <PaginationBar
            page={cartonItemsPagination.page}
            totalPages={cartonItemsPagination.totalPages}
            totalItems={cartonItemsPagination.totalItems}
            pageSize={cartonItemsPagination.pageSize}
            pageSizeOptions={[5, 10, 20, 50]}
            itemLabel="sản phẩm kiện hàng"
            compact
            ariaLabel="Phân trang sản phẩm trong kiện vận đơn"
            onPageChange={cartonItemsPagination.setPage}
            onPageSizeChange={cartonItemsPagination.setPageSize}
          />
        </div>
      ) : null}

      {trackingEvents.length > 0 ? (
        <div className="mt-4">
          <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
            Lịch sử quét vận chuyển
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
            ariaLabel="Phân trang lịch sử quét vận chuyển"
            onPageChange={trackingEventsPagination.setPage}
            onPageSizeChange={trackingEventsPagination.setPageSize}
          />
        </div>
      ) : null}
    </>
  );
}

export function OrderLookupClient({
  initialOrderCode = '',
  initialContact = '',
}: OrderLookupClientProps) {
  const [orderCode, setOrderCode] = useState(initialOrderCode);
  const [contact, setContact] = useState(initialContact);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<ExtendedPublicOrderLookupResponse | null>(
    null,
  );
  const [copiedTracking, setCopiedTracking] = useState<string | null>(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [realtimeBanner, setRealtimeBanner] = useState<string | null>(null);
  const [taxDocsRefreshTick, setTaxDocsRefreshTick] = useState(0);
  const [guestRmaOpen, setGuestRmaOpen] = useState(false);
  const [guestRmaItemIdx, setGuestRmaItemIdx] = useState(0);
  const [guestRmaType, setGuestRmaType] = useState<RmaType>(
    RmaType.WARRANTY_REPAIR,
  );
  const [guestRmaReason, setGuestRmaReason] = useState<RmaReasonCode>(
    RmaReasonCode.LOI_SAN_XUAT,
  );
  const [guestRmaNote, setGuestRmaNote] = useState('');
  const [submittingGuestRma, setSubmittingGuestRma] = useState(false);
  const [guestRmaFeedback, setGuestRmaFeedback] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);
  const shipmentsRef = useRef<HTMLElement | null>(null);
  const itemsRef = useRef<HTMLElement | null>(null);
  const rmasRef = useRef<HTMLElement | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const verifiedContactRef = useRef<string>(initialContact.trim());
  const lookupInFlightRef = useRef(false);

  useEffect(() => {
    const syncAuth = () => {
      setIsAuthenticated(Boolean(getStoredSession()?.accessToken));
    };
    syncAuth();
    return subscribeSession(syncAuth);
  }, []);

  const lookupShipments = useMemo(
    () => (Array.isArray(result?.shipments) ? result.shipments : []),
    [result?.shipments],
  );
  const lookupItems = useMemo(
    () => (Array.isArray(result?.items) ? result.items : []),
    [result?.items],
  );
  const lookupRmas = useMemo(
    () => (Array.isArray(result?.rmas) ? result.rmas : []),
    [result?.rmas],
  );
  const shipmentsPagination = usePagination(lookupShipments, {
    initialPageSize: 5,
    resetDeps: [result?.orderCode],
  });
  const itemsPagination = usePagination(lookupItems, {
    initialPageSize: 10,
    resetDeps: [result?.orderCode],
  });
  const rmasPagination = usePagination(lookupRmas, {
    initialPageSize: 5,
    resetDeps: [result?.orderCode],
  });

  const performLookup = useCallback(
    async (
      targetCode: string,
      targetContact: string,
      options?: { silent?: boolean },
    ) => {
      const cleanCode = targetCode.trim();
      const cleanContact = targetContact.trim();
      if (!cleanCode || !cleanContact) {
        if (!options?.silent) {
          setErrorMsg(
            'Vui lòng nhập đầy đủ Mã đơn hàng và Số điện thoại hoặc Email đặt hàng.',
          );
        }
        return;
      }

      if (lookupInFlightRef.current && options?.silent) {
        return;
      }
      lookupInFlightRef.current = true;
      if (!options?.silent) {
        setLoading(true);
        setErrorMsg(null);
        setRealtimeBanner(null);
      }

      const params = new URLSearchParams();
      params.set('orderCode', cleanCode);
      params.set('contact', cleanContact);
      if (cleanContact.includes('@')) {
        params.set('email', cleanContact);
      } else {
        params.set('phone', cleanContact);
      }

      const res = await apiFetch<ExtendedPublicOrderLookupResponse>(
        `/bff/v1/storefront/orders/lookup?${params.toString()}`,
        { skipAuthRefresh: true, timeoutMs: 10_000 },
      );

      lookupInFlightRef.current = false;
      if (!options?.silent) {
        setLoading(false);
      }
      if (!res.ok || !res.data) {
        if (!options?.silent) {
          setResult(null);
          if (res.status === 429) {
            setErrorMsg(
              'Bạn đã tra cứu quá nhiều lần trong 1 phút. Vui lòng đợi vài giây rồi thử lại.',
            );
          } else {
            setErrorMsg(
              res.error?.message ||
                'Không tìm thấy đơn hàng khớp với mã đơn và số điện thoại / email đã nhập.',
            );
          }
        }
        return;
      }

      verifiedContactRef.current = cleanContact;
      setResult(res.data);
    },
    [],
  );

  const activeOrderCode = result?.orderCode ?? null;

  useEffect(() => {
    if (!activeOrderCode) {
      return undefined;
    }

    const refreshSilent = () => {
      const activeContact = verifiedContactRef.current || contact.trim();
      if (!activeContact) return;
      setTaxDocsRefreshTick((prev) => prev + 1);
      void performLookup(activeOrderCode, activeContact, { silent: true });
    };

    try {
      const socket = createStorefrontSocket({
        reconnectionAttempts: 3,
        timeout: 5000,
      });
      socketRef.current = socket;

      socket.on('connect', () => {
        socket.emit('order:subscribe', {
          orderId: activeOrderCode,
          orderCode: activeOrderCode,
        });
      });

      socket.on('order:paid', () => {
        setRealtimeBanner(
          'Đã nhận thanh toán thành công — trạng thái đơn hàng và chứng từ vừa được cập nhật trực tiếp!',
        );
        refreshSilent();
      });

      socket.on('order:updated', (payload: { status?: OrderStatus }) => {
        if (payload?.status) {
          setRealtimeBanner(
            `Trạng thái đơn hàng vừa cập nhật: ${ORDER_STATUS_LABELS_VI[payload.status] ?? payload.status}`,
          );
        }
        refreshSilent();
      });

      socket.on('payment:late-alert', (payload?: { message?: string }) => {
        setRealtimeBanner(
          payload?.message?.trim() ||
            'Hệ thống vừa ghi nhận giao dịch chuyển khoản trễ sau 15 phút giữ kho — bộ phận Tài chính & CSKH sẽ đối soát hoàn tiền tự động.',
        );
        refreshSilent();
      });
    } catch {
      // Realtime socket optional when offline
    }

    const onVisibilityChange = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible'
      ) {
        refreshSilent();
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
  }, [activeOrderCode, contact, performLookup]);

  const didInitialAutoLookupRef = useRef(false);

  useEffect(() => {
    if (didInitialAutoLookupRef.current) return;
    let codeToRun = initialOrderCode.trim();
    let contactToRun = initialContact.trim();
    if ((!codeToRun || !contactToRun) && typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (!codeToRun) {
        codeToRun = (params.get('orderCode') ?? params.get('code') ?? '').trim();
        if (codeToRun) setOrderCode(codeToRun);
      }
      if (!contactToRun) {
        contactToRun = (
          params.get('contact') ??
          params.get('phone') ??
          params.get('email') ??
          ''
        ).trim();
        if (contactToRun) setContact(contactToRun);
      }
    }
    if (codeToRun && contactToRun) {
      didInitialAutoLookupRef.current = true;
      void performLookup(codeToRun, contactToRun);
    }
  }, [initialContact, initialOrderCode, performLookup]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void performLookup(orderCode, contact);
  };

  const handleLookupLinkedOrder = (linkedCode: string) => {
    setOrderCode(linkedCode);
    if (contact.trim()) {
      void performLookup(linkedCode, contact);
    }
  };

  const handleCopyTracking = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedTracking(code);
      window.setTimeout(() => {
        setCopiedTracking((prev) => (prev === code ? null : prev));
      }, 2000);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const activeTimelineIdx = result ? getOrderTimelineIndex(result.status) : -1;
  const warrantyStatus = useMemo(
    () =>
      result
        ? computeWarranty365Status(
            result.status,
            result.deliveredAt,
            result.updatedAt || result.createdAt,
          )
        : null,
    [result],
  );

  const isLookupDelivered =
    result?.status === OrderStatus.DELIVERED ||
    result?.status === OrderStatus.COMPLETED;
  const canGuestWarranty365 = Boolean(
    isLookupDelivered &&
      warrantyStatus?.state === 'active' &&
      (!warrantyStatus.expiresAtIso || warrantyStatus.remainingWarrantyDays > 0),
  );
  const canGuestReturn14d = Boolean(
    isLookupDelivered &&
      (!warrantyStatus?.expiresAtIso || warrantyStatus.remainingExchangeDays > 0),
  );

  const handleSubmitGuestRma = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!result || submittingGuestRma) return;
    const activeContact = (verifiedContactRef.current || contact).trim();
    if (!activeContact) {
      setGuestRmaFeedback({
        kind: 'error',
        text: 'Vui lòng nhập số điện thoại hoặc email đặt hàng để xác thực yêu cầu.',
      });
      return;
    }

    const chosenItem = lookupItems[guestRmaItemIdx] ?? lookupItems[0];
    if (!chosenItem) return;
    const resolvedOrderItemId =
      chosenItem.orderItemId ||
      chosenItem.id ||
      chosenItem.skuCode ||
      `item-${guestRmaItemIdx + 1}`;

    const built = buildCreateRmaPayload({
      orderItemId: resolvedOrderItemId,
      qty: 1,
      type: guestRmaType,
      exchangeMode: RmaExchangeMode.STANDARD_QC,
      reasonCode:
        guestRmaType === RmaType.WARRANTY_REPAIR
          ? RmaReasonCode.LOI_SAN_XUAT
          : guestRmaReason,
      customerNote: guestRmaNote,
    });
    if (!built.ok) {
      setGuestRmaFeedback({ kind: 'error', text: built.error });
      return;
    }

    setSubmittingGuestRma(true);
    setGuestRmaFeedback(null);

    const res = await apiFetch<RmaRequestDTO>(
      '/bff/v1/storefront/orders/lookup/rma',
      {
        method: 'POST',
        skipAuthRefresh: true,
        body: JSON.stringify({
          orderCode: result.orderCode,
          contact: activeContact,
          ...(activeContact.includes('@')
            ? { email: activeContact }
            : { phone: activeContact }),
          ...(chosenItem.skuCode ? { skuCode: chosenItem.skuCode } : {}),
          productName: chosenItem.productName,
          sizeCode: chosenItem.sizeCode,
          ...built.payload,
        }),
      },
    );

    setSubmittingGuestRma(false);
    if (res.ok) {
      const createdCode = res.data?.rmaCode ? ` #${res.data.rmaCode}` : '';
      setGuestRmaOpen(false);
      setGuestRmaNote('');
      setGuestRmaFeedback({
        kind: 'success',
        text: `Đã tiếp nhận yêu cầu ${RMA_TYPE_LABELS_VI[guestRmaType]}${createdCode} thành công.`,
      });
      await performLookup(result.orderCode, activeContact, { silent: true });
    } else {
      setGuestRmaFeedback({
        kind: 'error',
        text:
          res.error?.message ||
          'Chưa thể tạo yêu cầu hậu mãi lúc này. Vui lòng kiểm tra thông tin đơn hàng hoặc thử lại.',
      });
    }
  };

  return (
    <div className="mx-auto max-w-5xl px-4 py-10 sm:px-6 lg:px-10 lg:py-14">
      {/* Minimalist Retail Hero Header */}
      <header className="border-b border-[#E5E5E3] pb-8 text-center">
        <p className="eyebrow text-[#666660]">
          Tra cứu Đơn hàng &amp; Bảo hành 365 ngày · Không cần đăng nhập
        </p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-[#111111] sm:text-4xl">
          Theo dõi Hành trình Đơn hàng TryVibe Fashion Store
        </h1>
        <p className="mx-auto mt-3 max-w-2xl text-sm leading-relaxed text-[#666660]">
          Nhập mã đơn hàng cùng số điện thoại hoặc email đặt hàng để xem chi tiết từng kiện vận đơn
          tách kho, mã theo dõi ViettelPost / GHN / GHTK / AhaMove, chứng từ biên lai và thời hạn
          bảo hành điện tử 365 ngày.
        </p>
      </header>

      {/* Lookup Form Card */}
      <section className="mt-8 rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-6 shadow-xs sm:p-8">
        <form
          onSubmit={handleSubmit}
          data-testid="public-order-lookup-form"
          className="grid gap-4 md:grid-cols-[1fr_1fr_auto] md:items-end"
        >
          <label className="block text-xs">
            <span className="font-semibold uppercase tracking-[0.12em] text-[#666660]">
              Mã đơn hàng *
            </span>
            <input
              type="text"
              required
              value={orderCode}
              onChange={(e) => setOrderCode(e.target.value)}
              placeholder="VD: TX-20261201-001 hoặc ORD-EX-..."
              data-testid="lookup-order-code-input"
              className="mt-1.5 w-full rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-4 py-3 font-mono text-sm text-[#111111] outline-none transition-colors focus:border-[#111111] focus:bg-[#FFFFFF]"
            />
          </label>

          <label className="block text-xs">
            <span className="font-semibold uppercase tracking-[0.12em] text-[#666660]">
              Số điện thoại hoặc Email *
            </span>
            <input
              type="text"
              required
              value={contact}
              onChange={(e) => setContact(e.target.value)}
              placeholder="VD: 0901234567 hoặc email@domain.com"
              data-testid="lookup-contact-input"
              className="mt-1.5 w-full rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-4 py-3 text-sm text-[#111111] outline-none transition-colors focus:border-[#111111] focus:bg-[#FFFFFF]"
            />
          </label>

          <button
            type="submit"
            disabled={loading}
            data-testid="lookup-submit-btn"
            className="h-[46px] whitespace-nowrap rounded-lg bg-[#111111] px-7 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#27272A] disabled:opacity-50"
          >
            {loading ? 'Đang tra cứu...' : 'Tra cứu đơn hàng'}
          </button>
        </form>

        <p className="mt-3 text-[11px] text-[#666660]">
          Bảo mật quyền riêng tư: thông tin cá nhân (số điện thoại, email, địa chỉ) luôn được ẩn
          một phần trên trang tra cứu công khai.
        </p>

        {errorMsg ? (
          <div
            role="alert"
            data-testid="lookup-error-alert"
            className="mt-4 rounded-lg border border-[#C81E1E]/30 bg-[#FEF2F2] px-4 py-3 text-xs text-[#C81E1E]"
          >
            {errorMsg}
          </div>
        ) : null}
      </section>

      {/* Public Lookup Result */}
      {result ? (
        <div
          data-testid="public-order-lookup-result"
          className="mt-8 space-y-6"
        >
          {realtimeBanner ? (
            <div
              role="status"
              data-testid="lookup-realtime-banner"
              className="rounded-xl border border-[#15803D]/35 bg-[#F0FDF4] px-5 py-3 text-xs font-medium text-[#15803D]"
            >
              {realtimeBanner}
            </div>
          ) : null}

          {/* Order Header Summary */}
          <section className="rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-6">
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#E5E5E3] pb-5">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="eyebrow text-[#666660]">Kết quả tra cứu đơn hàng</p>
                  {result.orderChannel ? (
                    <span className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-0.5 text-[10px] font-medium text-[#111111]">
                      {ORDER_CHANNEL_LABELS_VI[result.orderChannel] ?? result.orderChannel}
                    </span>
                  ) : null}
                </div>
                <h2 className="mt-1 text-2xl font-semibold tracking-tight text-[#111111] sm:text-3xl">
                  Đơn hàng <span className="font-mono">#{result.orderCode}</span>
                </h2>
                <p className="mt-1.5 text-xs text-[#666660]">
                  Đặt lúc{' '}
                  <span className="whitespace-nowrap tabular-nums">
                    {new Date(result.createdAt).toLocaleString('vi-VN')}
                  </span>{' '}
                  · <strong className="text-[#111111]">{formatPaymentMethodVi(result.paymentMethod)}</strong> ·{' '}
                  <strong className="text-[#111111]">{formatCarrierBadge(result.shippingMethod).label}</strong>
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <span
                  className={`whitespace-nowrap rounded-lg px-3.5 py-1.5 text-xs font-semibold uppercase tracking-[0.1em] ${
                    result.status === OrderStatus.DELIVERED ||
                    result.status === OrderStatus.COMPLETED
                      ? 'bg-[#15803D] text-[#FFFFFF]'
                      : result.status === OrderStatus.CANCELLED ||
                          result.status === OrderStatus.FAILED_OUT_OF_STOCK ||
                          result.status === OrderStatus.LATE_PAYMENT_NEEDS_REFUND
                        ? 'bg-[#C81E1E] text-[#FFFFFF]'
                        : 'bg-[#111111] text-[#FFFFFF]'
                  }`}
                >
                  {ORDER_STATUS_LABELS_VI[result.status] ?? result.status}
                </span>

                {isAuthenticated ? (
                  <Link
                    href={`/don-hang/${encodeURIComponent(result.orderCode)}`}
                    className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-1.5 text-[11px] font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF]"
                  >
                    Trang chi tiết đầy đủ
                  </Link>
                ) : (
                  <Link
                    href={`/dang-nhap?returnTo=${encodeURIComponent(`/don-hang/${encodeURIComponent(result.orderCode)}`)}&reason=auth_required`}
                    title="Đăng nhập tài khoản đặt hàng để xem chi tiết đầy đủ, hủy đơn, đổi size hoặc đánh giá"
                    data-testid="lookup-login-for-detail-link"
                    className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-1.5 text-[11px] font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF]"
                  >
                    Đăng nhập xem chi tiết
                  </Link>
                )}
              </div>
            </div>

            {/* Linked Replacement / Parent Order Cards */}
            {result.replacementOrderCode || result.parentOrderCode ? (
              <div className="mt-5 grid gap-3 sm:grid-cols-2">
                {result.replacementOrderCode ? (
                  <div
                    data-testid="lookup-replacement-order-card"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-3.5 text-xs"
                  >
                    <div>
                      <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
                        Đơn đổi thay thế liên kết (RMA)
                      </p>
                      <p className="mt-0.5 font-mono text-sm font-semibold text-[#111111]">
                        #{result.replacementOrderCode}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleLookupLinkedOrder(result.replacementOrderCode!)}
                        className="whitespace-nowrap rounded-lg bg-[#111111] px-3.5 py-1.5 text-[11px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#27272A]"
                      >
                        Tra cứu đơn đổi
                      </button>
                      {isAuthenticated ? (
                        <Link
                          href={`/don-hang/${encodeURIComponent(result.replacementOrderCode)}`}
                          className="whitespace-nowrap text-[11px] font-semibold text-[#111111] underline underline-offset-4"
                        >
                          Mở chi tiết
                        </Link>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {result.parentOrderCode ? (
                  <div
                    data-testid="lookup-parent-order-card"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-3.5 text-xs"
                  >
                    <div>
                      <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
                        Đơn hàng gốc (đổi từ)
                      </p>
                      <p className="mt-0.5 font-mono text-sm font-semibold text-[#111111]">
                        #{result.parentOrderCode}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleLookupLinkedOrder(result.parentOrderCode!)}
                      className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-1.5 text-[11px] font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
                    >
                      Xem đơn gốc
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* 6-Step Progress Bar */}
            <ol className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
              {ORDER_TIMELINE_STEPS.map((step, idx) => {
                const reached = activeTimelineIdx >= idx && activeTimelineIdx >= 0;
                const current = activeTimelineIdx === idx;
                return (
                  <li
                    key={step.status}
                    className={`rounded-lg border p-3 transition-all ${
                      current
                        ? 'border-[#111111] bg-[#111111] text-[#FFFFFF] shadow-xs'
                        : reached
                          ? 'border-[#111111]/35 bg-[#FFFFFF] text-[#111111]'
                          : 'border-[#E5E5E3] bg-[#FFFFFF]/70 text-[#666660]'
                    }`}
                  >
                    <span className="font-mono text-[10px] uppercase tracking-[0.18em] opacity-75">
                      0{idx + 1}
                    </span>
                    <p className="mt-1 text-sm font-semibold leading-tight">
                      {step.label}
                    </p>
                    <p className="mt-1 text-[11px] opacity-80">
                      {getOrderTimelineStepDesc(step, result.paymentMethod)}
                    </p>
                  </li>
                );
              })}
            </ol>
          </section>

          {/* 365-Day Electronic Warranty & 14-Day Exchange Card */}
          {warrantyStatus ? (
            <section
              data-testid="order-warranty-365-card"
              className="rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-6 shadow-xs"
            >
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="eyebrow text-[#666660]">
                      Hậu mãi Điện tử TryVibe Fashion Store
                    </span>
                    {warrantyStatus.state === 'active' ? (
                      <span className="whitespace-nowrap rounded-lg border border-[#15803D]/35 bg-[#F0FDF4] px-2.5 py-0.5 text-[11px] font-semibold tabular-nums text-[#15803D]">
                        {warrantyStatus.expiresAtIso
                          ? `Còn ${warrantyStatus.remainingWarrantyDays}/365 ngày bảo hành`
                          : 'Bảo hành 365 ngày theo SĐT'}
                      </span>
                    ) : warrantyStatus.state === 'expired' ? (
                      <span className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-0.5 text-[11px] font-semibold text-[#666660]">
                        Đã hết hạn bảo hành 365 ngày
                      </span>
                    ) : warrantyStatus.state === 'pending' ? (
                      <span className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-0.5 text-[11px] font-semibold text-[#111111]">
                        Kích hoạt 365 ngày ngay khi nhận hàng
                      </span>
                    ) : (
                      <span className="whitespace-nowrap rounded-lg border border-[#C81E1E]/30 bg-[#FEF2F2] px-2.5 py-0.5 text-[11px] font-semibold text-[#C81E1E]">
                        Không áp dụng bảo hành
                      </span>
                    )}
                    {warrantyStatus.state === 'active' &&
                    warrantyStatus.expiresAtIso &&
                    warrantyStatus.remainingExchangeDays > 0 ? (
                      <span className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-0.5 text-[11px] font-semibold tabular-nums text-[#111111]">
                        Còn {warrantyStatus.remainingExchangeDays}/14 ngày đổi trả
                      </span>
                    ) : null}
                  </div>
                  <h3 className="text-lg font-semibold tracking-tight text-[#111111]">
                    Bảo hành Điện tử 365 Ngày &amp; Đổi trả 14 Ngày
                  </h3>
                  <p className="text-xs leading-relaxed text-[#666660]">
                    Bảo hành 365 ngày — Hư là sửa miễn phí (bung chỉ, khóa kéo, keo đế) bằng SĐT cho Quần áo, Giày dép &amp; Balo/Ví/Thắt lưng (không áp dụng bảo hành Nước hoa &amp; Boxer). Đổi trả trong 14 ngày (hàng ưu đãi ≥ 20% đổi size cùng mẫu; không đổi trả Tất/Vớ, Boxer &amp; Nước hoa).
                  </p>
                </div>

                <div className="shrink-0 rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-3.5 py-2.5 text-xs">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[#666660]">
                    SĐT đăng ký bảo hành
                  </p>
                  <p className="mt-0.5 whitespace-nowrap font-mono font-semibold tabular-nums text-[#111111]">
                    {result.maskedPhone}
                  </p>
                  {warrantyStatus.expiresAtIso ? (
                    <p className="mt-1 whitespace-nowrap text-[11px] tabular-nums text-[#666660]">
                      Hạn BH:{' '}
                      <strong className="text-[#111111]">
                        {new Date(warrantyStatus.expiresAtIso).toLocaleDateString('vi-VN')}
                      </strong>
                    </p>
                  ) : null}
                  {canGuestWarranty365 || canGuestReturn14d ? (
                    <button
                      type="button"
                      data-testid="lookup-open-rma-btn"
                      onClick={() => {
                        setGuestRmaType(
                          canGuestReturn14d
                            ? guestRmaType
                            : RmaType.WARRANTY_REPAIR,
                        );
                        setGuestRmaFeedback(null);
                        setGuestRmaOpen((prev) => !prev);
                      }}
                      className="mt-2.5 w-full cursor-pointer whitespace-nowrap rounded-lg bg-[#111111] px-3 py-1.5 text-[11px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#27272A]"
                    >
                      {guestRmaOpen
                        ? 'Đóng biểu mẫu hậu mãi'
                        : canGuestReturn14d
                          ? 'Gửi Bảo hành 365 ngày / Trả hàng'
                          : 'Yêu cầu Bảo hành 365 ngày'}
                    </button>
                  ) : null}
                </div>
              </div>

              {guestRmaFeedback ? (
                <p
                  role="status"
                  data-testid="lookup-guest-rma-feedback"
                  className={`mt-4 rounded-lg border px-4 py-2.5 text-xs font-medium ${
                    guestRmaFeedback.kind === 'success'
                      ? 'border-[#15803D]/35 bg-[#F0FDF4] text-[#15803D]'
                      : 'border-[#C81E1E]/30 bg-[#FEF2F2] text-[#C81E1E]'
                  }`}
                >
                  {guestRmaFeedback.text}
                </p>
              ) : null}

              {guestRmaOpen && (canGuestWarranty365 || canGuestReturn14d) ? (
                <form
                  onSubmit={handleSubmitGuestRma}
                  data-testid="lookup-guest-rma-section"
                  className="mt-5 space-y-3.5 border-t border-[#E5E5E3] pt-5 text-xs"
                >
                  <div className="grid gap-3 sm:grid-cols-2">
                    <button
                      type="button"
                      data-testid="lookup-rma-type-warranty"
                      disabled={!canGuestWarranty365}
                      onClick={() => {
                        setGuestRmaType(RmaType.WARRANTY_REPAIR);
                        setGuestRmaReason(RmaReasonCode.LOI_SAN_XUAT);
                      }}
                      className={`rounded-lg border p-3 text-left transition-colors disabled:opacity-45 ${
                        guestRmaType === RmaType.WARRANTY_REPAIR
                          ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                          : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111] hover:border-[#111111]'
                      }`}
                    >
                      <p className="font-semibold">
                        Bảo hành sửa chữa 365 ngày
                      </p>
                      <p className="mt-0.5 text-[11px] opacity-80">
                        Miễn phí sửa đường may, khóa kéo, cúc, keo đế
                      </p>
                    </button>

                    <button
                      type="button"
                      data-testid="lookup-rma-type-return"
                      disabled={!canGuestReturn14d}
                      onClick={() => setGuestRmaType(RmaType.RETURN_REFUND)}
                      className={`rounded-lg border p-3 text-left transition-colors disabled:opacity-45 ${
                        guestRmaType === RmaType.RETURN_REFUND
                          ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                          : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111] hover:border-[#111111]'
                      }`}
                    >
                      <p className="font-semibold">
                        Trả &amp; Hoàn tiền (14 ngày)
                      </p>
                      <p className="mt-0.5 text-[11px] opacity-80">
                        Áp dụng trong 14 ngày đầu từ khi nhận hàng
                      </p>
                    </button>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block">
                      <span className="font-semibold text-[#666660]">
                        Sản phẩm trong đơn
                      </span>
                      <select
                        value={guestRmaItemIdx}
                        onChange={(e) =>
                          setGuestRmaItemIdx(Number(e.target.value) || 0)
                        }
                        className="mt-1 w-full rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-xs text-[#111111]"
                      >
                        {lookupItems.map((it, idx) => (
                          <option
                            key={`${it.skuCode ?? it.productName}-${idx}`}
                            value={idx}
                          >
                            {it.productName} · {it.colorName} · Size{' '}
                            {it.sizeCode}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="block">
                      <span className="font-semibold text-[#666660]">
                        Lý do chi tiết
                      </span>
                      <select
                        value={
                          guestRmaType === RmaType.WARRANTY_REPAIR
                            ? RmaReasonCode.LOI_SAN_XUAT
                            : guestRmaReason
                        }
                        disabled={guestRmaType === RmaType.WARRANTY_REPAIR}
                        onChange={(e) =>
                          setGuestRmaReason(e.target.value as RmaReasonCode)
                        }
                        className="mt-1 w-full rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-xs text-[#111111] disabled:bg-[#F6F6F5]"
                      >
                        <option value={RmaReasonCode.LOI_SAN_XUAT}>
                          Lỗi đường may / khóa kéo / cúc / keo đế
                        </option>
                        <option value={RmaReasonCode.SAI_KICH_CO_CHAT}>
                          Mặc hơi chật
                        </option>
                        <option value={RmaReasonCode.SAI_KICH_CO_RONG}>
                          Mặc hơi rộng
                        </option>
                        <option value={RmaReasonCode.SAI_MAU_MO_TA}>
                          Màu sắc khác kỳ vọng
                        </option>
                        <option value={RmaReasonCode.KHAC}>Lý do khác</option>
                      </select>
                    </label>
                  </div>

                  <label className="block">
                    <span className="font-semibold text-[#666660]">
                      Mô tả tình trạng cần hỗ trợ ({guestRmaNote.length}/
                      {RMA_CUSTOMER_NOTE_MAX_LEN})
                    </span>
                    <textarea
                      rows={2}
                      maxLength={RMA_CUSTOMER_NOTE_MAX_LEN}
                      value={guestRmaNote}
                      onChange={(e) =>
                        setGuestRmaNote(
                          e.target.value.slice(0, RMA_CUSTOMER_NOTE_MAX_LEN),
                        )
                      }
                      placeholder="Mô tả vị trí bung chỉ, hỏng khóa kéo hoặc ghi chú gửi xưởng..."
                      className="mt-1 w-full resize-none rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-xs text-[#111111] outline-none focus:border-[#111111]"
                    />
                  </label>

                  <div className="flex justify-end gap-2">
                    <button
                      type="submit"
                      disabled={submittingGuestRma}
                      data-testid="lookup-guest-rma-submit-btn"
                      className="cursor-pointer rounded-lg bg-[#111111] px-5 py-2 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#27272A] disabled:opacity-50"
                    >
                      {submittingGuestRma
                        ? 'Đang gửi yêu cầu...'
                        : `Gửi yêu cầu ${RMA_TYPE_LABELS_VI[guestRmaType]}`}
                    </button>
                  </div>
                </form>
              ) : null}
            </section>
          ) : null}

          {/* Guest Lookup Live RMA & 365-Day Warranty Progress */}
          {lookupRmas.length > 0 ? (
            <section
              ref={rmasRef}
              data-testid="lookup-rmas-section"
              className="scroll-mt-28 rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-6 shadow-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="eyebrow text-[#666660]">
                    Tiến độ Đổi trả &amp; Bảo hành 365 ngày
                  </p>
                  <h3 className="mt-1 text-xl font-semibold tracking-tight text-[#111111]">
                    Phiếu hậu mãi đang xử lý ({lookupRmas.length})
                  </h3>
                </div>
              </div>

              <ul className="mt-4 space-y-3">
                {rmasPagination.pageItems.map((rma, idx) => {
                  const rawType = (rma.rmaType ?? rma.type ?? '') as RmaType;
                  const typeLabel =
                    RMA_TYPE_LABELS_VI[rawType] ??
                    (rawType || 'Yêu cầu hậu mãi');
                  const statusLabel =
                    LOOKUP_RMA_STATUS_LABELS_VI[String(rma.status)] ??
                    String(rma.status);
                  const returnTracking =
                    rma.returnTrackingNumber || rma.returnTrackingCode || null;
                  return (
                    <li
                      key={rma.id ?? `${rma.rmaCode}-${idx}`}
                      data-testid="lookup-rma-card"
                      className="rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] p-4 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="whitespace-nowrap font-mono font-semibold text-[#111111]">
                            #{rma.rmaCode}
                          </span>
                          <span className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-0.5 font-semibold text-[#111111]">
                            {typeLabel}
                          </span>
                        </div>
                        <span className="whitespace-nowrap rounded-lg bg-[#111111] px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-[#FFFFFF]">
                          {statusLabel}
                        </span>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-[#666660]">
                        {returnTracking ? (
                          <span>
                            Mã vận đơn gửi về:{' '}
                            <code className="font-mono font-semibold text-[#111111]">
                              {returnTracking}
                            </code>
                          </span>
                        ) : null}
                        {rma.replacementOrderCode ? (
                          <button
                            type="button"
                            onClick={() =>
                              handleLookupLinkedOrder(rma.replacementOrderCode!)
                            }
                            className="cursor-pointer font-semibold text-[#111111] underline underline-offset-4"
                          >
                            Xem đơn đổi #{rma.replacementOrderCode}
                          </button>
                        ) : null}
                      </div>
                      {rma.customerNote ? (
                        <p className="mt-1.5 text-[11px] text-[#666660]">
                          Ghi chú: “{rma.customerNote}”
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              <PaginationBar
                page={rmasPagination.page}
                totalPages={rmasPagination.totalPages}
                totalItems={rmasPagination.totalItems}
                pageSize={rmasPagination.pageSize}
                pageSizeOptions={[5, 10, 20, 50]}
                itemLabel="phiếu hậu mãi"
                compact
                scrollTargetRef={rmasRef}
                ariaLabel="Phân trang phiếu đổi trả và bảo hành"
                onPageChange={rmasPagination.setPage}
                onPageSizeChange={rmasPagination.setPageSize}
              />
            </section>
          ) : null}

          {/* Split Shipments & Live Tracking Timeline */}
          <section
            ref={shipmentsRef}
            data-testid="lookup-shipments-section"
            className="scroll-mt-28 rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-6 shadow-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="eyebrow text-[#666660]">
                  Vận đơn &amp; Hành trình Giao vận
                </p>
                <h3 className="mt-1 text-2xl font-semibold tracking-tight text-[#111111]">
                  {result.shipments.length > 1
                    ? `Đơn hàng được giao tách thành ${result.shipments.length} kiện từ đa kho`
                    : 'Thông tin Kiện hàng & Lịch sử Vận chuyển'}
                </h3>
              </div>
              <span className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-1 font-mono text-[11px] tabular-nums text-[#111111]">
                {result.shipments.length} kiện vận đơn
              </span>
            </div>

            {result.shipments.length === 0 ? (
              <p className="mt-4 rounded-lg border border-dashed border-[#D4D4D0] bg-[#F6F6F5] px-4 py-4 text-xs text-[#666660]">
                Đơn hàng đang được chuẩn bị tại kho TryVibe Fashion Store. Mã vận đơn sẽ tự động hiển thị ngay
                khi bàn giao cho đơn vị vận chuyển.
              </p>
            ) : (
              <div className="mt-5 space-y-4">
                {shipmentsPagination.pageItems.map((shipment, idx) => {
                  const globalIdx = shipmentsPagination.startItem - 1 + idx;
                  const carrier = formatCarrierBadge(shipment.carrier);
                  return (
                    <article
                      key={shipment.id}
                      data-testid="lookup-shipment-card"
                      className="rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E5E3] pb-3.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="whitespace-nowrap rounded-lg bg-[#111111] px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] tabular-nums text-[#FFFFFF]">
                            Kiện {globalIdx + 1}/{result.shipments.length}
                          </span>
                          {shipment.warehouseLabel ? (
                            <span className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-0.5 text-[11px] font-medium text-[#111111]">
                              {formatWarehouseLabel(shipment.warehouseLabel)}
                            </span>
                          ) : null}
                          <span
                            className={`whitespace-nowrap rounded-lg border px-2.5 py-0.5 text-[11px] font-medium ${carrier.badgeClass}`}
                          >
                            {carrier.label}
                          </span>
                        </div>

                        <span className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-1 text-[11px] font-semibold text-[#111111]">
                          {formatShipmentStatusVi(shipment.status)}
                        </span>
                      </div>

                      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[#666660]">Mã vận đơn:</span>
                          <code className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-1 font-mono font-semibold text-[#111111]">
                            {shipment.trackingCode}
                          </code>
                          <button
                            type="button"
                            onClick={() => void handleCopyTracking(shipment.trackingCode)}
                            className="whitespace-nowrap text-[11px] font-semibold text-[#111111] underline underline-offset-4 hover:text-[#666660]"
                          >
                            {copiedTracking === shipment.trackingCode ? 'Đã sao chép' : 'Sao chép'}
                          </button>
                        </div>
                        <span className="whitespace-nowrap text-[11px] tabular-nums text-[#666660]">
                          Cập nhật: {new Date(shipment.updatedAt).toLocaleString('vi-VN')}
                        </span>
                      </div>

                      <LookupShipmentSubLists shipment={shipment} />
                    </article>
                  );
                })}
              </div>
            )}
            <PaginationBar
              page={shipmentsPagination.page}
              totalPages={shipmentsPagination.totalPages}
              totalItems={shipmentsPagination.totalItems}
              pageSize={shipmentsPagination.pageSize}
              pageSizeOptions={[5, 10, 20, 50]}
              itemLabel="kiện vận đơn"
              compact
              scrollTargetRef={shipmentsRef}
              ariaLabel="Phân trang kiện vận đơn"
              onPageChange={shipmentsPagination.setPage}
              onPageSizeChange={shipmentsPagination.setPageSize}
            />
          </section>

          {/* Stage 7: Purchase Receipt PDF (QR) & E-Invoice (VAT) Documents */}
          <OrderTaxDocumentsSection
            mode="lookup"
            orderCode={result.orderCode}
            orderStatus={result.status}
            paymentMethod={result.paymentMethod}
            createdAt={result.createdAt}
            paidAt={result.paidAt ?? null}
            vatInvoiceRequested={result.vatInvoiceRequested}
            vatRequestDeadlineAt={
              (result as PublicOrderLookupResponse & { vatRequestDeadlineAt?: string | null })
                .vatRequestDeadlineAt ?? null
            }
            defaultBuyerName={result.maskedRecipientName}
            defaultBuyerPhone={result.maskedPhone}
            defaultBuyerEmail={result.maskedEmail ?? null}
            defaultBuyerAddress={result.maskedAddress}
            fallbackItems={filterActiveReceiptFallbackItems(
              result.items,
              (it, activeQty, idx) => ({
                skuCode: it.skuCode ?? `TV-SKU-${idx + 1}`,
                productName: it.productName,
                colorName: it.colorName,
                sizeCode: it.sizeCode,
                qty: activeQty,
                unitPriceVnd: it.unitPriceVnd,
                lineTotalVnd: it.unitPriceVnd * activeQty,
              }),
            )}
            orderSubtotalVnd={result.subtotalVnd}
            orderDiscountVnd={result.discountVnd ?? 0}
            orderShippingFeeVnd={result.shippingFeeVnd}
            lookupContact={verifiedContactRef.current || contact}
            refreshTrigger={taxDocsRefreshTick}
            onVatRequested={() =>
              performLookup(
                result.orderCode,
                verifiedContactRef.current || contact,
                { silent: true },
              )
            }
          />

          {/* Bottom Grid: Itemized List + Masked Customer PII & Payment Summary */}
          <div className="grid gap-6 lg:grid-cols-[1.35fr_0.9fr]">
            <section
              ref={itemsRef}
              className="scroll-mt-28 rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-6 shadow-xs"
            >
              <p className="eyebrow text-[#666660]">
                Sản phẩm trong đơn hàng · {result.items.length} sản phẩm
              </p>
              <ul className="mt-4 divide-y divide-[#E5E5E3]">
                {itemsPagination.pageItems.map((item, idx) => {
                  const activeQty = computeActiveOrderItemQty(item);
                  const imageSrc = normalizeMediaUrl(item.imageUrl);
                  return (
                    <li
                      key={`${item.skuCode ?? item.productName}-${itemsPagination.startItem + idx}`}
                      className="flex items-start gap-4 py-4 first:pt-0 last:pb-0"
                    >
                      <div className="h-20 w-14 shrink-0 overflow-hidden rounded-none border border-[#E5E5E3] bg-[#F4F4F4]">
                        {imageSrc ? (
                          <img
                            src={imageSrc}
                            alt={item.productName}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <div className="flex h-full items-center justify-center text-xs font-semibold text-[#666660]">
                            TV
                          </div>
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0">
                            <h4
                              title={item.productName}
                              className="max-w-[300px] truncate text-base font-semibold text-[#111111]"
                            >
                              {item.productName}
                            </h4>
                            <p className="mt-0.5 text-xs text-[#666660]">
                              {item.colorName} · Size {item.sizeCode} · SL{' '}
                              <span className="tabular-nums">{activeQty}</span>
                              {item.cancelledQty && item.cancelledQty > 0 ? (
                                <span className="ml-2 whitespace-nowrap rounded-lg bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-900">
                                  Đã hủy {item.cancelledQty}/{item.qty}
                                </span>
                              ) : null}
                            </p>
                          </div>
                          <p className="whitespace-nowrap font-mono text-sm font-semibold tabular-nums text-[#111111]">
                            {FORMAT_VND(computeActiveOrderItemLineTotalVnd(item))}
                          </p>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
              <PaginationBar
                page={itemsPagination.page}
                totalPages={itemsPagination.totalPages}
                totalItems={itemsPagination.totalItems}
                pageSize={itemsPagination.pageSize}
                pageSizeOptions={[5, 10, 20, 50]}
                itemLabel="sản phẩm"
                compact
                scrollTargetRef={itemsRef}
                ariaLabel="Phân trang sản phẩm tra cứu đơn hàng"
                onPageChange={itemsPagination.setPage}
                onPageSizeChange={itemsPagination.setPageSize}
              />
            </section>

            <aside className="space-y-5">
              {/* Masked Customer PII Card */}
              <div
                data-testid="lookup-masked-customer-card"
                className="rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-5 text-xs"
              >
                <p className="eyebrow text-[#666660]">Người nhận (đã che bảo mật)</p>
                <p className="mt-2 font-semibold text-[#111111]">
                  {result.maskedRecipientName} ·{' '}
                  <span className="whitespace-nowrap font-mono tabular-nums">
                    {result.maskedPhone}
                  </span>
                </p>
                {result.maskedEmail ? (
                  <p className="mt-0.5 font-mono text-[11px] text-[#666660]">
                    {result.maskedEmail}
                  </p>
                ) : null}
                <p className="mt-1.5 text-[#666660]">{result.maskedAddress}</p>
              </div>

              {/* Payment Summary */}
              <div className="rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-5 text-xs">
                <p className="eyebrow text-[#666660]">Tổng kết đơn hàng</p>
                <div className="mt-3.5 space-y-2 text-[#666660]">
                  <div className="flex justify-between gap-2">
                    <span>Tạm tính</span>
                    <span className="whitespace-nowrap font-mono tabular-nums text-[#111111]">
                      {FORMAT_VND(result.subtotalVnd)}
                    </span>
                  </div>
                  {result.discountVnd && result.discountVnd > 0 ? (
                    <div className="flex justify-between gap-2 font-medium text-[#15803D]">
                      <span>Ưu đãi áp dụng</span>
                      <span className="whitespace-nowrap font-mono tabular-nums">
                        −{FORMAT_VND(result.discountVnd)}
                      </span>
                    </div>
                  ) : null}
                  <div className="flex justify-between gap-2">
                    <span>Phí giao vận</span>
                    <span className="whitespace-nowrap font-mono tabular-nums text-[#111111]">
                      {result.shippingFeeVnd > 0
                        ? `+${FORMAT_VND(result.shippingFeeVnd)}`
                        : 'Miễn phí'}
                    </span>
                  </div>
                </div>
                <div className="mt-4 flex items-baseline justify-between border-t border-[#E5E5E3] pt-3.5">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
                    Tổng cộng
                  </span>
                  <b className="whitespace-nowrap font-mono text-xl font-bold tabular-nums text-[#111111]">
                    {FORMAT_VND(result.totalAmountVnd)}
                  </b>
                </div>
              </div>
            </aside>
          </div>
        </div>
      ) : null}
    </div>
  );
}
