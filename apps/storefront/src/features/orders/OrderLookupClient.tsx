'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  OrderStatus,
  type PublicOrderLookupResponse,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { apiFetch, getStoredSession, subscribeSession } from '@/lib/api-client';
import { FORMAT_VND } from '@/lib/catalog-data';
import {
  formatCarrierBadge,
  formatPaymentMethodVi,
  formatShipmentStatusVi,
  formatWarehouseLabel,
  ORDER_CHANNEL_LABELS_VI,
  ORDER_STATUS_LABELS_VI,
} from './shipment-helpers';
import { OrderTaxDocumentsSection } from './OrderTaxDocumentsSection';

export interface OrderLookupClientProps {
  initialOrderCode?: string;
  initialContact?: string;
}

const TIMELINE_STEPS: Array<{ status: OrderStatus; label: string; desc: string }> = [
  { status: OrderStatus.PENDING_RESERVATION, label: 'Khởi tạo', desc: 'Giữ tồn kho tại xưởng' },
  { status: OrderStatus.AWAITING_PAYMENT, label: 'Chờ thanh toán', desc: 'Đang đối soát thanh toán' },
  { status: OrderStatus.CONFIRMED, label: 'Đã xác nhận', desc: 'Xác nhận & phân bổ kho' },
  { status: OrderStatus.PACKING, label: 'Đang đóng gói', desc: 'Là hơi & đóng hộp signature' },
  { status: OrderStatus.SHIPPED, label: 'Đang giao vận', desc: 'Đã bàn giao hãng vận chuyển' },
  { status: OrderStatus.DELIVERED, label: 'Đã giao', desc: 'Hoàn tất giao nhận' },
];

function getTimelineIndex(status: OrderStatus): number {
  if (status === OrderStatus.COMPLETED) return TIMELINE_STEPS.length - 1;
  return TIMELINE_STEPS.findIndex((step) => step.status === status);
}

export function OrderLookupClient({
  initialOrderCode = '',
  initialContact = '',
}: OrderLookupClientProps) {
  const [orderCode, setOrderCode] = useState(initialOrderCode);
  const [contact, setContact] = useState(initialContact);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<PublicOrderLookupResponse | null>(null);
  const [copiedTracking, setCopiedTracking] = useState<string | null>(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const shipmentsRef = useRef<HTMLElement | null>(null);
  const itemsRef = useRef<HTMLElement | null>(null);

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
  const shipmentsPagination = usePagination(lookupShipments, {
    initialPageSize: 5,
    resetDeps: [result?.orderCode],
  });
  const itemsPagination = usePagination(lookupItems, {
    initialPageSize: 10,
    resetDeps: [result?.orderCode],
  });

  const performLookup = useCallback(async (targetCode: string, targetContact: string) => {
    const cleanCode = targetCode.trim();
    const cleanContact = targetContact.trim();
    if (!cleanCode || !cleanContact) {
      setErrorMsg('Vui lòng nhập đầy đủ Mã đơn hàng và Số điện thoại hoặc Email đặt hàng.');
      return;
    }

    setLoading(true);
    setErrorMsg(null);

    const params = new URLSearchParams();
    params.set('orderCode', cleanCode);
    params.set('contact', cleanContact);
    if (cleanContact.includes('@')) {
      params.set('email', cleanContact);
    } else {
      params.set('phone', cleanContact);
    }

    const res = await apiFetch<PublicOrderLookupResponse>(
      `/bff/v1/storefront/orders/lookup?${params.toString()}`,
      { skipAuthRefresh: true, timeoutMs: 10_000 },
    );

    setLoading(false);
    if (!res.ok || !res.data) {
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
      return;
    }

    setResult(res.data);
  }, []);

  useEffect(() => {
    if (initialOrderCode.trim() && initialContact.trim()) {
      void performLookup(initialOrderCode, initialContact);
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

  const activeTimelineIdx = result ? getTimelineIndex(result.status) : -1;

  return (
    <div className="mx-auto max-w-5xl px-4 py-10 sm:px-6 lg:px-10 lg:py-14">
      {/* Editorial Hero Header */}
      <header className="border-b border-[#B08A4A]/25 pb-8 text-center">
        <p className="eyebrow text-[#8A672C]">
          Tra cứu Đơn hàng Trực tuyến · Không cần đăng nhập
        </p>
        <h1 className="mt-2 font-editorial text-4xl font-light text-[#1C1410] sm:text-5xl">
          Theo dõi Hành trình Thiết kế Atelier
        </h1>
        <p className="mx-auto mt-3 max-w-2xl text-sm leading-relaxed text-[#6B5B4C]">
          Nhập mã đơn hàng cùng số điện thoại hoặc email đặt hàng để xem chi tiết từng kiện vận đơn
          tách kho, mã theo dõi ViettelPost / GHN / GHTK / AhaMove và đơn đổi thay thế (nếu có).
        </p>
      </header>

      {/* Lookup Form Card */}
      <section className="mt-8 rounded-[28px] border border-[#B08A4A]/35 bg-white/95 p-6 shadow-sm sm:p-8">
        <form
          onSubmit={handleSubmit}
          data-testid="public-order-lookup-form"
          className="grid gap-4 md:grid-cols-[1fr_1fr_auto] md:items-end"
        >
          <label className="block text-xs">
            <span className="font-medium uppercase tracking-[0.14em] text-[#5C4B41]">
              Mã đơn hàng *
            </span>
            <input
              type="text"
              required
              value={orderCode}
              onChange={(e) => setOrderCode(e.target.value)}
              placeholder="VD: TX-20261201-001 hoặc ORD-EX-..."
              data-testid="lookup-order-code-input"
              className="mt-1.5 w-full rounded-xl border border-[#B08A4A]/40 bg-[#FBF7EF]/60 px-4 py-3 font-mono text-sm text-[#1C1410] outline-none transition-colors focus:border-[#8A672C] focus:bg-white"
            />
          </label>

          <label className="block text-xs">
            <span className="font-medium uppercase tracking-[0.14em] text-[#5C4B41]">
              Số điện thoại hoặc Email *
            </span>
            <input
              type="text"
              required
              value={contact}
              onChange={(e) => setContact(e.target.value)}
              placeholder="VD: 0901234567 hoặc email@domain.com"
              data-testid="lookup-contact-input"
              className="mt-1.5 w-full rounded-xl border border-[#B08A4A]/40 bg-[#FBF7EF]/60 px-4 py-3 text-sm text-[#1C1410] outline-none transition-colors focus:border-[#8A672C] focus:bg-white"
            />
          </label>

          <button
            type="submit"
            disabled={loading}
            data-testid="lookup-submit-btn"
            className="btn btn--gold !h-[46px] !px-7 !text-xs disabled:opacity-50"
          >
            {loading ? 'Đang tra cứu...' : 'Tra cứu đơn hàng'}
          </button>
        </form>

        <p className="mt-3 text-[11px] text-[#7A6A5B]">
          Bảo mật quyền riêng tư: thông tin cá nhân (số điện thoại, email, địa chỉ) luôn được ẩn
          một phần trên trang tra cứu công khai.
        </p>

        {errorMsg ? (
          <div
            role="alert"
            data-testid="lookup-error-alert"
            className="mt-4 rounded-2xl border border-[#8B2E2E]/30 bg-[#FFF5F4] px-4 py-3 text-xs text-[#8B2E2E]"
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
          {/* Order Header Summary */}
          <section className="rounded-[28px] border border-[#B08A4A]/35 bg-[#FBF7EF] p-6 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#B08A4A]/20 pb-5">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="eyebrow text-[#8A672C]">Kết quả tra cứu đơn hàng</p>
                  {result.orderChannel ? (
                    <span className="rounded-full border border-[#B08A4A]/40 bg-white px-2.5 py-0.5 text-[10px] font-medium text-[#5C431C]">
                      {ORDER_CHANNEL_LABELS_VI[result.orderChannel] ?? result.orderChannel}
                    </span>
                  ) : null}
                </div>
                <h2 className="mt-1 font-editorial text-3xl font-light text-[#1C1410] sm:text-4xl">
                  Đơn hàng #{result.orderCode}
                </h2>
                <p className="mt-1.5 text-xs text-[#6B5B4C]">
                  Đặt lúc {new Date(result.createdAt).toLocaleString('vi-VN')} ·{' '}
                  <strong>{formatPaymentMethodVi(result.paymentMethod)}</strong> ·{' '}
                  <strong>{formatCarrierBadge(result.shippingMethod).label}</strong>
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <span
                  className={`rounded-full px-4 py-1.5 text-xs font-medium uppercase tracking-[0.14em] ${
                    result.status === OrderStatus.DELIVERED ||
                    result.status === OrderStatus.COMPLETED
                      ? 'bg-emerald-900 text-emerald-100'
                      : result.status === OrderStatus.CANCELLED ||
                          result.status === OrderStatus.FAILED_OUT_OF_STOCK ||
                          result.status === OrderStatus.LATE_PAYMENT_NEEDS_REFUND
                        ? 'bg-amber-900 text-amber-100'
                        : 'bg-[#1C1410] text-[#EBCF8F]'
                  }`}
                >
                  {ORDER_STATUS_LABELS_VI[result.status] ?? result.status}
                </span>

                {isAuthenticated ? (
                  <Link
                    href={`/don-hang/${encodeURIComponent(result.orderCode)}`}
                    className="rounded-full border border-[#8A672C]/50 bg-white px-4 py-1.5 text-[11px] font-medium uppercase tracking-[0.12em] text-[#5C431C] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                  >
                    Trang chi tiết đầy đủ
                  </Link>
                ) : (
                  <Link
                    href={`/dang-nhap?returnTo=${encodeURIComponent(`/don-hang/${encodeURIComponent(result.orderCode)}`)}&reason=auth_required`}
                    title="Đăng nhập tài khoản đặt hàng để xem chi tiết đầy đủ, hủy đơn, đổi size hoặc đánh giá"
                    data-testid="lookup-login-for-detail-link"
                    className="rounded-full border border-[#8A672C]/50 bg-white px-4 py-1.5 text-[11px] font-medium uppercase tracking-[0.12em] text-[#5C431C] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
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
                    className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#B08A4A]/55 bg-[#F4EBDA]/80 px-4 py-3.5 text-xs"
                  >
                    <div>
                      <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[#8A672C]">
                        Đơn đổi thay thế liên kết (RMA)
                      </p>
                      <p className="mt-0.5 font-mono text-sm font-semibold text-[#1C1410]">
                        #{result.replacementOrderCode}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleLookupLinkedOrder(result.replacementOrderCode!)}
                        className="rounded-full bg-[#1C1410] px-3.5 py-1.5 text-[11px] font-medium uppercase tracking-[0.12em] text-[#EBCF8F]"
                      >
                        Tra cứu đơn đổi
                      </button>
                      {isAuthenticated ? (
                        <Link
                          href={`/don-hang/${encodeURIComponent(result.replacementOrderCode)}`}
                          className="text-[11px] font-medium text-[#8A672C] underline underline-offset-4"
                        >
                          Mở chi tiết
                        </Link>
                      ) : (
                        <Link
                          href={`/dang-nhap?returnTo=${encodeURIComponent(`/don-hang/${encodeURIComponent(result.replacementOrderCode)}`)}&reason=auth_required`}
                          className="text-[11px] font-medium text-[#8A672C] underline underline-offset-4"
                        >
                          Đăng nhập mở chi tiết
                        </Link>
                      )}
                    </div>
                  </div>
                ) : null}

                {result.parentOrderCode ? (
                  <div
                    data-testid="lookup-parent-order-card"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#B08A4A]/35 bg-white px-4 py-3.5 text-xs"
                  >
                    <div>
                      <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[#7A6A5B]">
                        Đơn hàng gốc (đổi từ)
                      </p>
                      <p className="mt-0.5 font-mono text-sm font-semibold text-[#1C1410]">
                        #{result.parentOrderCode}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleLookupLinkedOrder(result.parentOrderCode!)}
                      className="rounded-full border border-[#8A672C]/50 px-3.5 py-1.5 text-[11px] font-medium uppercase tracking-[0.12em] text-[#5C431C] hover:bg-[#F4EBDA]"
                    >
                      Xem đơn gốc
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* 6-Step Progress Bar */}
            <ol className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
              {TIMELINE_STEPS.map((step, idx) => {
                const reached = activeTimelineIdx >= idx && activeTimelineIdx >= 0;
                const current = activeTimelineIdx === idx;
                return (
                  <li
                    key={step.status}
                    className={`rounded-2xl border p-3 transition-all ${
                      current
                        ? 'border-[#1C1410] bg-[#1C1410] text-[#FBF7EF] shadow-md'
                        : reached
                          ? 'border-[#B08A4A]/55 bg-[#F4EBDA]/75 text-[#1C1410]'
                          : 'border-[#B08A4A]/20 bg-white/70 text-[#8D7E70]'
                    }`}
                  >
                    <span className="font-mono text-[10px] uppercase tracking-[0.2em] opacity-75">
                      0{idx + 1}
                    </span>
                    <p className="mt-1 font-editorial text-base font-medium leading-tight">
                      {step.label}
                    </p>
                    <p className="mt-1 text-[11px] opacity-80">{step.desc}</p>
                  </li>
                );
              })}
            </ol>
          </section>

          {/* Split Shipments & Live Tracking Timeline */}
          <section
            ref={shipmentsRef}
            data-testid="lookup-shipments-section"
            className="scroll-mt-28 rounded-[28px] border border-[#B08A4A]/30 bg-white/95 p-6 shadow-sm"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="eyebrow text-[#8A672C]">
                  Vận đơn &amp; Hành trình Giao vận
                </p>
                <h3 className="mt-1 font-editorial text-3xl font-light text-[#1C1410]">
                  {result.shipments.length > 1
                    ? `Đơn hàng được giao tách thành ${result.shipments.length} kiện từ đa kho`
                    : 'Thông tin Kiện hàng & Lịch sử Vận chuyển'}
                </h3>
              </div>
              <span className="rounded-full border border-[#B08A4A]/40 bg-[#FBF7EF] px-3 py-1 font-mono text-[11px] text-[#5C431C]">
                {result.shipments.length} kiện vận đơn
              </span>
            </div>

            {result.shipments.length === 0 ? (
              <p className="mt-4 rounded-2xl border border-dashed border-[#B08A4A]/35 bg-[#FBF7EF]/60 px-4 py-4 text-xs text-[#6B5B4C]">
                Đơn hàng đang được chuẩn bị tại xưởng Atelier. Mã vận đơn sẽ tự động hiển thị ngay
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
                      className="rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF]/55 p-5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 pb-3.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded-full bg-[#1C1410] px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[#EBCF8F]">
                            Kiện {globalIdx + 1}/{result.shipments.length}
                          </span>
                          {shipment.warehouseLabel ? (
                            <span className="rounded-full border border-[#B08A4A]/45 bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#2B2019]">
                              {formatWarehouseLabel(shipment.warehouseLabel)}
                            </span>
                          ) : null}
                          <span
                            className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${carrier.badgeClass}`}
                          >
                            {carrier.label}
                          </span>
                        </div>

                        <span className="rounded-full border border-[#1C1410]/20 bg-white px-3 py-1 text-[11px] font-medium text-[#1C1410]">
                          {formatShipmentStatusVi(shipment.status)}
                        </span>
                      </div>

                      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[#6B5B4C]">Mã vận đơn:</span>
                          <code className="rounded-lg border border-[#B08A4A]/35 bg-white px-2.5 py-1 font-mono font-semibold text-[#1C1410]">
                            {shipment.trackingCode}
                          </code>
                          <button
                            type="button"
                            onClick={() => void handleCopyTracking(shipment.trackingCode)}
                            className="text-[11px] font-medium text-[#8A672C] underline underline-offset-4"
                          >
                            {copiedTracking === shipment.trackingCode ? 'Đã sao chép' : 'Sao chép'}
                          </button>
                        </div>
                        <span className="text-[11px] text-[#7A6A5B]">
                          Cập nhật: {new Date(shipment.updatedAt).toLocaleString('vi-VN')}
                        </span>
                      </div>

                      {Array.isArray(shipment.items) && shipment.items.length > 0 ? (
                        <div className="mt-3.5 rounded-xl border border-[#B08A4A]/20 bg-white p-3">
                          <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                            Sản phẩm trong kiện hàng này
                          </p>
                          <ul className="mt-2 space-y-1.5 text-xs text-[#2B2019]">
                            {shipment.items.map((sItem, itemIdx) => (
                              <li
                                key={`${shipment.id}-item-${itemIdx}`}
                                className="flex items-center justify-between gap-2"
                              >
                                <span>
                                  {sItem.productName}
                                  {sItem.sizeCode ? ` · Size ${sItem.sizeCode}` : ''}
                                </span>
                                <span className="font-mono text-[11px] font-medium text-[#5C431C]">
                                  ×{sItem.qty}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}

                      {Array.isArray(shipment.trackingEvents) &&
                      shipment.trackingEvents.length > 0 ? (
                        <div className="mt-4">
                          <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                            Lịch sử quét vận chuyển
                          </p>
                          <ol className="mt-2.5 space-y-2.5 border-l-2 border-[#B08A4A]/40 pl-4">
                            {shipment.trackingEvents.map((ev, evIdx) => (
                              <li
                                key={ev.id ?? `${shipment.id}-ev-${evIdx}`}
                                className="relative text-xs"
                              >
                                <span
                                  aria-hidden="true"
                                  className={`absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full border-2 border-white ${
                                    evIdx === 0 ? 'bg-[#1C1410]' : 'bg-[#B08A4A]'
                                  }`}
                                />
                                <div className="flex flex-wrap items-baseline justify-between gap-2">
                                  <p className="font-medium text-[#1C1410]">
                                    {ev.description || formatShipmentStatusVi(String(ev.status))}
                                  </p>
                                  <span className="font-mono text-[10px] text-[#7A6A5B]">
                                    {new Date(ev.occurredAt).toLocaleString('vi-VN')}
                                  </span>
                                </div>
                                {ev.location ? (
                                  <p className="mt-0.5 text-[11px] text-[#6B5B4C]">
                                    Vị trí: {ev.location}
                                  </p>
                                ) : null}
                              </li>
                            ))}
                          </ol>
                        </div>
                      ) : null}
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
              pageSizeOptions={[5, 10]}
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
            createdAt={result.createdAt}
            paidAt={result.paidAt ?? null}
            vatInvoiceRequested={result.vatInvoiceRequested}
            vatRequestDeadlineAt={
              (result as PublicOrderLookupResponse & { vatRequestDeadlineAt?: string | null })
                .vatRequestDeadlineAt ?? null
            }
            lookupContact={contact}
            onVatRequested={() => performLookup(result.orderCode, contact)}
          />

          {/* Bottom Grid: Itemized List + Masked Customer PII & Payment Summary */}
          <div className="grid gap-6 lg:grid-cols-[1.35fr_0.9fr]">
            <section
              ref={itemsRef}
              className="scroll-mt-28 rounded-[28px] border border-[#B08A4A]/28 bg-white/95 p-6 shadow-sm"
            >
              <p className="eyebrow text-[#8A672C]">
                Thiết kế trong đơn hàng · {result.items.length} sản phẩm
              </p>
              <ul className="mt-4 divide-y divide-[#B08A4A]/20">
                {itemsPagination.pageItems.map((item, idx) => (
                  <li
                    key={`${item.skuCode ?? item.productName}-${itemsPagination.startItem + idx}`}
                    className="flex items-start gap-4 py-4 first:pt-0 last:pb-0"
                  >
                    <div className="h-20 w-14 shrink-0 overflow-hidden rounded-xl border border-[#B08A4A]/25 bg-[#F8F4EC] p-1">
                      {item.imageUrl ? (
                        <img
                          src={item.imageUrl}
                          alt={item.productName}
                          className="h-full w-full object-contain"
                        />
                      ) : (
                        <div className="flex h-full items-center justify-center font-editorial text-xs text-[#8A672C]">
                          T&amp;V
                        </div>
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <h4 className="font-editorial text-xl text-[#1C1410]">
                            {item.productName}
                          </h4>
                          <p className="mt-0.5 text-xs text-[#6B5B4C]">
                            {item.colorName} · Size {item.sizeCode} · SL {item.qty}
                            {item.cancelledQty && item.cancelledQty > 0 ? (
                              <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-900">
                                Đã hủy {item.cancelledQty}
                              </span>
                            ) : null}
                          </p>
                        </div>
                        <p className="font-editorial text-lg text-[#1C1410]">
                          {FORMAT_VND(item.unitPriceVnd * item.qty)}
                        </p>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
              <PaginationBar
                page={itemsPagination.page}
                totalPages={itemsPagination.totalPages}
                totalItems={itemsPagination.totalItems}
                pageSize={itemsPagination.pageSize}
                pageSizeOptions={[10, 20]}
                itemLabel="thiết kế"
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
                className="rounded-[24px] border border-[#B08A4A]/30 bg-white p-5 text-xs"
              >
                <p className="eyebrow text-[#8A672C]">Người nhận (đã che bảo mật)</p>
                <p className="mt-2 font-medium text-[#1C1410]">
                  {result.maskedRecipientName} · {result.maskedPhone}
                </p>
                {result.maskedEmail ? (
                  <p className="mt-0.5 font-mono text-[11px] text-[#6B5B4C]">
                    {result.maskedEmail}
                  </p>
                ) : null}
                <p className="mt-1.5 text-[#6B5B4C]">{result.maskedAddress}</p>
              </div>

              {/* Payment Summary */}
              <div className="rounded-[24px] border border-[#B08A4A]/30 bg-[#F4EBDA]/65 p-5 text-xs">
                <p className="eyebrow text-[#8A672C]">Tổng kết đơn hàng</p>
                <div className="mt-3.5 space-y-2 text-[#5C4B41]">
                  <div className="flex justify-between">
                    <span>Tạm tính</span>
                    <span>{FORMAT_VND(result.subtotalVnd)}</span>
                  </div>
                  {result.discountVnd && result.discountVnd > 0 ? (
                    <div className="flex justify-between font-medium text-emerald-800">
                      <span>Ưu đãi áp dụng</span>
                      <span>−{FORMAT_VND(result.discountVnd)}</span>
                    </div>
                  ) : null}
                  <div className="flex justify-between">
                    <span>Phí giao vận</span>
                    <span>
                      {result.shippingFeeVnd > 0
                        ? `+${FORMAT_VND(result.shippingFeeVnd)}`
                        : 'Miễn phí'}
                    </span>
                  </div>
                </div>
                <div className="mt-4 flex items-baseline justify-between border-t border-[#B08A4A]/25 pt-3.5">
                  <span className="text-[11px] uppercase tracking-[0.18em] text-[#6B5B4C]">
                    Tổng cộng
                  </span>
                  <b className="font-editorial text-2xl text-[#1C1410]">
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
