'use client';

import { useEffect, type ChangeEvent } from 'react';
import {
  EInvoiceKind,
  EInvoiceStatus,
  OrderChannel,
  OrderStatus,
  ReceiptType,
  type EInvoiceDTO,
  type OrderDTO,
  type OrderItemDTO,
  type PaymentReceiptDTO,
  type WarehouseDto,
} from '@atelier/contracts';
import { PrinterIcon } from '../../AdminIcons';
import {
  EINVOICE_KIND_META,
  EINVOICE_STATUS_META,
  RECEIPT_TYPE_META,
  buildPublicReceiptVerifyUrl,
  formatInvoiceDisplayNo,
} from '../finance/einvoice-utils';
import {
  FORMAT_VND,
  ORDER_CHANNEL_LABELS,
  ORDER_STATUS_STYLE,
  PAYMENT_METHOD_LABELS,
  SHIPPING_METHOD_LABELS,
  formatCancelReasonVi,
  formatDateTime,
  formatWarehouseLabel,
  getOrderShipments,
} from './order-utils';

export interface OrderDetailDrawerProps {
  order: OrderDTO | null;
  warehouses: readonly WarehouseDto[];
  receipts: readonly PaymentReceiptDTO[];
  einvoices: readonly EInvoiceDTO[];
  canEditOrder: boolean;
  canReadEInvoice: boolean;
  busyAction: string | null;
  // Pack photo inline state
  isPackingOpen: boolean;
  packPhotoUrl: string;
  packPhotoUploading: boolean;
  packPhotoProgress: number;
  packPhotoPreviewUrl: string | null;
  packPhotoMeta: { fileName: string; sizeKb: number } | null;
  packPhotoError: string | null;
  onTogglePacking: () => void;
  onChangePackPhotoUrl: (url: string) => void;
  onPackPhotoFileChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onResetPackPhoto: () => void;
  onConfirmPack: (orderCode: string) => void;
  // Order actions
  onClose: () => void;
  onPrintInvoice: (order: OrderDTO) => void;
  onEditOrder: (order: OrderDTO) => void;
  onOpenEditHistory: (orderCode: string) => void;
  onGoShipments: () => void;
  onTransitionOrder: (orderCode: string, step: 'deliver' | 'complete') => void;
  onCancelOrder: (order: OrderDTO) => void;
  onPartialCancelItem: (order: OrderDTO, item: OrderItemDTO) => void;
  onJumpToOrderCode: (orderCode: string) => void;
  onDownloadReceiptPdf: (receipt: PaymentReceiptDTO) => void;
  onDownloadEInvoiceDoc: (einvoice: EInvoiceDTO, kind: 'pdf' | 'xml') => void;
}

export function OrderDetailDrawer({
  order,
  warehouses,
  receipts,
  einvoices,
  canEditOrder,
  canReadEInvoice,
  busyAction,
  isPackingOpen,
  packPhotoUrl,
  packPhotoUploading,
  packPhotoProgress,
  packPhotoPreviewUrl,
  packPhotoMeta,
  packPhotoError,
  onTogglePacking,
  onChangePackPhotoUrl,
  onPackPhotoFileChange,
  onResetPackPhoto,
  onConfirmPack,
  onClose,
  onPrintInvoice,
  onEditOrder,
  onOpenEditHistory,
  onGoShipments,
  onTransitionOrder,
  onCancelOrder,
  onPartialCancelItem,
  onJumpToOrderCode,
  onDownloadReceiptPdf,
  onDownloadEInvoiceDoc,
}: OrderDetailDrawerProps) {
  useEffect(() => {
    if (!order) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [order, onClose]);

  if (!order) return null;

  const badge = ORDER_STATUS_STYLE[order.status] ?? {
    label: order.status,
    cls: 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#1C1410]',
  };
  const shipments = getOrderShipments(order);
  const canPrePackMutate =
    order.status === OrderStatus.PENDING_RESERVATION ||
    order.status === OrderStatus.AWAITING_PAYMENT ||
    order.status === OrderStatus.CONFIRMED ||
    order.status === OrderStatus.PACKING;
  const canCompleteOrder =
    order.status === OrderStatus.DELIVERED ||
    order.status === OrderStatus.SHIPPED;

  const channelLabel =
    ORDER_CHANNEL_LABELS[order.orderChannel ?? OrderChannel.STOREFRONT] ||
    order.orderChannel ||
    'Website';
  const paymentLabel =
    PAYMENT_METHOD_LABELS[order.paymentMethod] || order.paymentMethod;
  const shippingLabel =
    SHIPPING_METHOD_LABELS[order.shippingMethod] || order.shippingMethod;

  const hasTaxDocs =
    canReadEInvoice &&
    (receipts.length > 0 ||
      einvoices.length > 0 ||
      Boolean(order.vatInvoiceRequested));

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Chi tiết đơn hàng ${order.orderCode}`}
      data-testid={`order-detail-drawer-${order.orderCode}`}
      className="fixed inset-0 z-50 flex justify-end bg-[#1C1410]/60 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-full w-full max-w-2xl flex-col bg-[#FFFDF9] text-[#1C1410] shadow-2xl">
        {/* Drawer Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/25 bg-[#FBF7EF] px-6 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-mono text-lg font-bold text-[#1C1410]">
                {order.orderCode}
              </h3>
              <span
                className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium ${badge.cls}`}
              >
                {badge.label}
              </span>
              {order.editVersion && order.editVersion > 1 ? (
                <span className="rounded-full border border-[#B08A4A]/35 bg-white px-2 py-0.5 font-mono text-[10px] text-[#8A672C]">
                  Đã sửa {order.editVersion - 1} lần
                </span>
              ) : null}
            </div>
            <p className="mt-1 text-xs text-[#7A6A5B]">
              Tạo lúc {formatDateTime(order.createdAt)} · {channelLabel} ·{' '}
              {paymentLabel} · {shippingLabel}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng chi tiết đơn hàng"
            className="shrink-0 rounded-full border border-[#B08A4A]/40 bg-white px-3 py-1 text-xs font-medium text-[#5C4B41] hover:border-[#1C1410] hover:text-[#1C1410]"
          >
            Đóng ✕
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5 text-xs">
          {/* Linked Exchange Orders / Cancel Reason Alerts */}
          {(order.parentOrderCode ||
            order.replacementOrderCode ||
            order.cancelReason) && (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-2">
                {order.parentOrderCode ? (
                  <button
                    type="button"
                    onClick={() => onJumpToOrderCode(order.parentOrderCode!)}
                    className="rounded-full border border-[#B08A4A]/45 bg-[#FFF8EB] px-3 py-1 font-mono text-[11px] text-[#8A5A12] hover:bg-[#F4EBDA]"
                  >
                    Đơn đổi từ: {order.parentOrderCode} →
                  </button>
                ) : null}
                {order.replacementOrderCode ? (
                  <button
                    type="button"
                    onClick={() =>
                      onJumpToOrderCode(order.replacementOrderCode!)
                    }
                    className="rounded-full border border-[#2E6B47]/45 bg-[#EBF9F1] px-3 py-1 font-mono text-[11px] font-semibold text-[#1E4B32] hover:bg-[#D9F3E4]"
                  >
                    Đơn đổi mới: {order.replacementOrderCode} →
                  </button>
                ) : null}
              </div>

              {order.cancelReason ? (
                <div className="rounded-2xl border border-[#8B2E2E]/35 bg-[#FFF5F4] px-4 py-2.5 text-xs text-[#8B2E2E]">
                  <strong>Lý do hủy:</strong>{' '}
                  {formatCancelReasonVi(order.cancelReason)}
                </div>
              ) : null}
            </div>
          )}

          {/* Customer & Shipping Info */}
          <section className="rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/70 p-4">
            <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
              Thông tin người nhận &amp; Giao hàng
            </h4>
            <dl className="mt-2.5 grid gap-2 sm:grid-cols-2">
              <div>
                <dt className="text-[11px] text-[#7A6A5B]">Người nhận</dt>
                <dd className="mt-0.5 font-medium text-[#1C1410]">
                  {order.shippingAddress?.recipientName || '—'} ·{' '}
                  {order.shippingAddress?.phone || '—'}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-[#7A6A5B]">Email</dt>
                <dd className="mt-0.5 truncate text-[#1C1410]">
                  {order.customerEmail || '—'}
                </dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="text-[11px] text-[#7A6A5B]">Địa chỉ giao</dt>
                <dd className="mt-0.5 text-[#1C1410]">
                  {[
                    order.shippingAddress?.streetLine,
                    order.shippingAddress?.wardName,
                    order.shippingAddress?.districtName,
                    order.shippingAddress?.provinceName,
                  ]
                    .filter(Boolean)
                    .join(', ') || 'Nhận tại cửa hàng'}
                </dd>
              </div>
              {shipments.length > 0 ? (
                <div className="sm:col-span-2">
                  <dt className="text-[11px] text-[#7A6A5B]">
                    Mã vận đơn ({shipments.length} kiện)
                  </dt>
                  <dd className="mt-1 flex flex-wrap gap-1.5">
                    {shipments.map((sh) => (
                      <span
                        key={sh.id}
                        className="rounded-full border border-[#B08A4A]/35 bg-white px-2.5 py-0.5 font-mono text-[11px] text-[#1C1410]"
                      >
                        {sh.trackingCode} ({sh.carrier} ·{' '}
                        {formatWarehouseLabel(sh.warehouseCode, warehouses)})
                      </span>
                    ))}
                  </dd>
                </div>
              ) : null}
            </dl>
          </section>

          {/* Inline Pack Photo Section */}
          {isPackingOpen && order.status === OrderStatus.CONFIRMED ? (
            <section className="space-y-3 rounded-2xl border border-[#B08A4A]/45 bg-white p-4">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                  Đóng gói hộp quà &amp; Ảnh xác nhận
                </h4>
                <button
                  type="button"
                  onClick={onTogglePacking}
                  className="text-[11px] text-[#7A6A5B] hover:text-[#1C1410]"
                >
                  Thu gọn
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label
                  data-testid="pack-photo-upload-btn"
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[#B08A4A]/55 bg-[#F4EBDA] px-3.5 py-1.5 text-[11px] font-semibold text-[#1C1410] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F] ${
                    packPhotoUploading ? 'pointer-events-none opacity-60' : ''
                  }`}
                >
                  {packPhotoUploading
                    ? `Đang tải lên (${packPhotoProgress}%)...`
                    : '↑ Tải ảnh hộp quà (≤ 10MB)'}
                  <input
                    type="file"
                    data-testid="pack-photo-file-input"
                    accept="image/jpeg,image/png,image/webp"
                    disabled={packPhotoUploading}
                    onChange={onPackPhotoFileChange}
                    className="hidden"
                  />
                </label>

                <input
                  type="url"
                  value={packPhotoUrl}
                  onChange={(e) => onChangePackPhotoUrl(e.target.value)}
                  placeholder="Hoặc dán đường dẫn ảnh đóng gói..."
                  className="min-w-[200px] flex-1 rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-1.5 font-mono text-[11px]"
                />
              </div>

              {packPhotoUploading || packPhotoProgress === 100 ? (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10.5px] text-[#7A6A5B]">
                    <span>
                      {packPhotoUploading
                        ? 'Đang kiểm định & tải ảnh lên kho...'
                        : '✓ Ảnh hộp quà đã sẵn sàng'}
                    </span>
                    <span className="font-mono tabular-nums">
                      {packPhotoProgress}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#F4EBDA]">
                    <div
                      style={{ width: `${packPhotoProgress}%` }}
                      className={`h-full rounded-full transition-all duration-300 ${
                        packPhotoProgress === 100
                          ? 'bg-[#2E6B47]'
                          : 'bg-[#B08A4A]'
                      }`}
                    />
                  </div>
                </div>
              ) : null}

              {packPhotoError ? (
                <p
                  role="alert"
                  className="rounded-lg border border-[#8B2E2E]/35 bg-[#FFF5F4] px-3 py-1.5 text-[11px] text-[#8B2E2E]"
                >
                  {packPhotoError}
                </p>
              ) : null}

              {packPhotoPreviewUrl || packPhotoUrl.trim() ? (
                <div className="flex items-center gap-3 rounded-xl border border-[#B08A4A]/25 bg-[#FBF7EF] p-2.5">
                  <img
                    src={packPhotoPreviewUrl || packPhotoUrl.trim()}
                    alt={`Ảnh đóng gói đơn ${order.orderCode}`}
                    data-testid="pack-photo-preview"
                    className="h-14 w-14 rounded-lg border border-[#B08A4A]/30 bg-white object-cover"
                  />
                  <div className="min-w-0 flex-1 text-[11px]">
                    <p className="font-medium text-[#1C1410]">
                      Ảnh hộp quà đóng gói
                      {packPhotoMeta
                        ? ` · ${packPhotoMeta.fileName} (${packPhotoMeta.sizeKb} KB)`
                        : ''}
                    </p>
                    <p className="mt-0.5 truncate font-mono text-[10px] text-[#7A6A5B]">
                      {packPhotoUrl.trim()}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={onResetPackPhoto}
                    className="rounded-full border border-[#B08A4A]/40 px-2.5 py-1 text-[10px] text-[#5C4B41]"
                  >
                    Xóa ảnh
                  </button>
                </div>
              ) : null}

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={
                    packPhotoUploading ||
                    busyAction === `pack-${order.orderCode}`
                  }
                  onClick={() => onConfirmPack(order.orderCode)}
                  className="rounded-full bg-[#1C1410] px-5 py-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#EBCF8F] disabled:opacity-50"
                >
                  {busyAction === `pack-${order.orderCode}`
                    ? 'Đang lưu...'
                    : 'Xác nhận đã đóng gói'}
                </button>
              </div>
            </section>
          ) : null}

          {/* Order Items */}
          <section className="rounded-2xl border border-[#B08A4A]/25 bg-white p-4">
            <div className="flex items-center justify-between">
              <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                Sản phẩm trong đơn ({order.items.length})
              </h4>
              <span className="font-mono text-sm font-bold tabular-nums text-[#1C1410]">
                Tổng: {FORMAT_VND(order.totalAmountVnd)}
              </span>
            </div>

            {order.voucherCode ? (
              <p className="mt-1.5 text-[11px] text-[#2E6B47]">
                Áp dụng mã giảm giá <strong>{order.voucherCode}</strong> (-
                {FORMAT_VND(order.voucherDiscountVnd)})
              </p>
            ) : null}

            <div className="mt-3 divide-y divide-[#B08A4A]/15">
              {order.items.map((item) => {
                const cancelledQty = item.cancelledQty ?? 0;
                const activeQty = Math.max(0, item.qty - cancelledQty);
                return (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-3 py-2.5"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-[#1C1410]">
                        {item.productName}{' '}
                        <span className="text-[#7A6A5B]">
                          ({item.colorName} · Size {item.sizeCode}) × {item.qty}
                        </span>
                      </p>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-[#7A6A5B]">
                        <span>
                          Kho xuất:{' '}
                          <strong className="font-medium text-[#5C4B41]">
                            {formatWarehouseLabel(
                              item.assignedWarehouseCode,
                              warehouses,
                            )}
                          </strong>
                        </span>
                        {cancelledQty > 0 ? (
                          <span className="font-medium text-[#8B2E2E]">
                            · Đã hủy {cancelledQty}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <span className="whitespace-nowrap font-mono font-semibold tabular-nums text-[#8A672C]">
                        {FORMAT_VND(item.netRefundableUnitVnd)}
                      </span>
                      {canEditOrder && canPrePackMutate && activeQty > 0 ? (
                        <button
                          type="button"
                          data-testid={`btn-partial-cancel-${item.id}`}
                          onClick={() => onPartialCancelItem(order, item)}
                          className="whitespace-nowrap rounded-full border border-[#8B2E2E]/40 px-2.5 py-0.5 text-[10px] font-medium text-[#8B2E2E] hover:bg-[#8B2E2E] hover:text-white"
                        >
                          Hủy dòng
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Receipts & E-Invoices */}
          {hasTaxDocs ? (
            <section
              data-testid={`order-tax-docs-${order.orderCode}`}
              className="rounded-2xl border border-[#B08A4A]/25 bg-white p-4"
            >
              <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                Biên lai &amp; Hóa đơn điện tử
              </h4>

              <div className="mt-3 space-y-2">
                {receipts.map((rc) => {
                  const rMeta =
                    RECEIPT_TYPE_META[rc.receiptType] ??
                    RECEIPT_TYPE_META[ReceiptType.PAYMENT];
                  return (
                    <div
                      key={rc.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#B08A4A]/25 bg-[#FBF7EF] px-3 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${rMeta.lightCls}`}
                        >
                          Biên lai {rMeta.label}
                        </span>
                        <strong className="font-mono text-xs text-[#1C1410]">
                          {rc.receiptNumber}
                        </strong>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          data-testid={`order-receipt-pdf-${rc.receiptNumber}`}
                          disabled={busyAction === `ord-receipt-pdf-${rc.id}`}
                          onClick={() => onDownloadReceiptPdf(rc)}
                          className="rounded-full bg-[#1C1410] px-3 py-1 text-[10.5px] font-medium text-[#EBCF8F] hover:opacity-90 disabled:opacity-50"
                        >
                          ↓ Tải PDF
                        </button>
                        <a
                          href={buildPublicReceiptVerifyUrl(
                            rc.publicVerifyToken,
                            rc.publicVerifyUrl,
                          )}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="rounded-full border border-[#2E6B47]/40 bg-[#EBF9F1] px-3 py-1 text-[10.5px] font-medium text-[#1E4B32]"
                        >
                          Xác thực QR ↗
                        </a>
                      </div>
                    </div>
                  );
                })}

                {einvoices.map((inv) => {
                  const stMeta =
                    EINVOICE_STATUS_META[inv.status] ??
                    EINVOICE_STATUS_META[EInvoiceStatus.DRAFT];
                  const kMeta =
                    EINVOICE_KIND_META[inv.invoiceKind] ??
                    EINVOICE_KIND_META[EInvoiceKind.ORIGINAL];
                  const issued =
                    inv.status !== EInvoiceStatus.REQUESTED &&
                    inv.status !== EInvoiceStatus.DRAFT;
                  return (
                    <div
                      key={inv.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#B08A4A]/30 bg-[#FFFDF9] px-3 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${stMeta.lightCls}`}
                        >
                          {stMeta.label}
                        </span>
                        {inv.invoiceKind !== EInvoiceKind.ORIGINAL ? (
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] ${kMeta.lightCls}`}
                          >
                            {kMeta.shortLabel}
                          </span>
                        ) : null}
                        <strong className="font-mono text-xs text-[#1C1410]">
                          {formatInvoiceDisplayNo(inv.symbol, inv.invoiceNumber)}
                        </strong>
                      </div>
                      {issued ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            data-testid={`order-einvoice-pdf-${inv.id}`}
                            disabled={
                              busyAction === `ord-einvoice-pdf-${inv.id}`
                            }
                            onClick={() => onDownloadEInvoiceDoc(inv, 'pdf')}
                            className="rounded-full bg-[#1E4B32] px-3 py-1 text-[10.5px] font-medium text-white hover:opacity-90 disabled:opacity-50"
                          >
                            ↓ HĐĐT PDF
                          </button>
                          <button
                            type="button"
                            data-testid={`order-einvoice-xml-${inv.id}`}
                            disabled={
                              busyAction === `ord-einvoice-xml-${inv.id}`
                            }
                            onClick={() => onDownloadEInvoiceDoc(inv, 'xml')}
                            className="rounded-full border border-[#B08A4A]/50 bg-[#FBF7EF] px-3 py-1 text-[10.5px] font-medium text-[#5C431C] hover:bg-[#F4EBDA] disabled:opacity-50"
                          >
                            ↓ XML
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}

                {order.vatInvoiceRequested && einvoices.length === 0 ? (
                  <div className="rounded-xl border border-[#D9822B]/40 bg-[#FFF6E5] px-3 py-2 text-[11px] text-[#9A5B13]">
                    Khách yêu cầu xuất hóa đơn VAT
                    {order.buyerVatInfo?.taxCode
                      ? ` · MST ${order.buyerVatInfo.taxCode}`
                      : ''}
                    {order.buyerVatInfo?.companyName
                      ? ` · ${order.buyerVatInfo.companyName}`
                      : ''}
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}
        </div>

        {/* Sticky Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#B08A4A]/25 bg-[#FBF7EF] px-6 py-4">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid={`btn-print-invoice-${order.orderCode}`}
              onClick={() => onPrintInvoice(order)}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#B08A4A]/50 bg-white px-3.5 py-1.5 text-[11px] font-medium text-[#1C1410] hover:bg-[#F4EBDA]"
            >
              <PrinterIcon size={13} />
              In phiếu giao
            </button>

            {canEditOrder && canPrePackMutate ? (
              <button
                type="button"
                data-testid={`btn-edit-order-${order.orderCode}`}
                onClick={() => onEditOrder(order)}
                className="rounded-full border border-[#B08A4A]/50 bg-white px-3.5 py-1.5 text-[11px] font-medium text-[#8A672C] hover:bg-[#F4EBDA]"
              >
                Sửa đơn
              </button>
            ) : null}

            <button
              type="button"
              data-testid={`btn-edit-history-${order.orderCode}`}
              onClick={() => onOpenEditHistory(order.orderCode)}
              className="rounded-full border border-[#B08A4A]/35 bg-white px-3.5 py-1.5 text-[11px] text-[#5C4B41] hover:border-[#1C1410]"
            >
              Lịch sử sửa
            </button>

            {canPrePackMutate ? (
              <button
                type="button"
                data-testid={`btn-cancel-order-${order.orderCode}`}
                onClick={() => onCancelOrder(order)}
                className="rounded-full border border-[#8B2E2E]/45 bg-white px-3.5 py-1.5 text-[11px] font-medium text-[#8B2E2E] hover:bg-[#8B2E2E] hover:text-white"
              >
                Hủy đơn
              </button>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {order.status === OrderStatus.CONFIRMED ? (
              <button
                type="button"
                onClick={onTogglePacking}
                className="rounded-full bg-[#1C1410] px-4 py-1.5 text-[11px] font-semibold text-[#EBCF8F] hover:opacity-90"
              >
                {isPackingOpen ? 'Ẩn đóng gói' : 'Đóng gói + Ảnh'}
              </button>
            ) : null}

            {order.status === OrderStatus.PACKING ||
            order.status === OrderStatus.CONFIRMED ? (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onGoShipments();
                }}
                className="rounded-full border border-[#1C1410] bg-white px-3.5 py-1.5 text-[11px] font-semibold text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
              >
                Giao vận →
              </button>
            ) : null}

            {order.status === OrderStatus.SHIPPED ? (
              <button
                type="button"
                disabled={busyAction === `deliver-${order.orderCode}`}
                onClick={() => onTransitionOrder(order.orderCode, 'deliver')}
                className="rounded-full bg-[#1E4B32] px-4 py-1.5 text-[11px] font-semibold text-white disabled:opacity-50"
              >
                {busyAction === `deliver-${order.orderCode}`
                  ? 'Đang xử lý...'
                  : 'Xác nhận đã giao'}
              </button>
            ) : null}

            {canCompleteOrder ? (
              <button
                type="button"
                data-testid={`btn-complete-order-${order.orderCode}`}
                disabled={busyAction === `complete-${order.orderCode}`}
                onClick={() => onTransitionOrder(order.orderCode, 'complete')}
                className="rounded-full bg-[#1C1410] px-4 py-1.5 text-[11px] font-semibold text-[#EBCF8F] hover:opacity-90 disabled:opacity-50"
              >
                {busyAction === `complete-${order.orderCode}`
                  ? 'Đang xử lý...'
                  : 'Hoàn tất đơn'}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
