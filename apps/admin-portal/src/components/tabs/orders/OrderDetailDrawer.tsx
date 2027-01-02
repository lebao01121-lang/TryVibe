'use client';

import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  EInvoiceKind,
  EInvoiceStatus,
  ExchangePolicy,
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  ReceiptType,
  ShippingMethod,
  resolveYaMeItemPolicy,
  type EInvoiceDTO,
  type OrderDTO,
  type OrderItemDTO,
  type OrderShipmentDTO,
  type PaymentReceiptDTO,
  type Role,
  type WarehouseDto,
} from '@atelier/contracts';
import { dispatchAdminNavigate } from '@/lib/admin-cross-tab-intent';
import { PrinterIcon } from '../../AdminIcons';
import {
  EINVOICE_KIND_META,
  EINVOICE_STATUS_META,
  RECEIPT_TYPE_META,
  buildPublicReceiptVerifyUrl,
  formatInvoiceDisplayNo,
} from '../finance/einvoice-utils';
import type { HumanSkuDisplayMeta } from '../procurement/procurement-utils';
import { OrderGarmentThumb } from './OrderGarmentThumb';
import {
  FORMAT_VND,
  ORDER_CHANNEL_LABELS,
  ORDER_STATUS_STYLE,
  PAYMENT_METHOD_LABELS,
  SHIPPING_METHOD_LABELS,
  cleanOrderColorName,
  formatCancelReasonVi,
  formatDateTime,
  formatExchangePolicyVi,
  formatWarehouseLabel,
  formatWarrantyPolicyVi,
  getDistinctAssignedWarehouses,
  getOrderShipments,
  isGiftBoxPhotoRequired,
  maskPhoneForOrderStaff,
  maskStreetAddressForOrderStaff,
  shouldMaskOrderStaffCustomerPii,
} from './order-utils';

export interface OrderDetailDrawerProps {
  order: OrderDTO | null;
  warehouses: readonly WarehouseDto[];
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta> | null;
  receipts: readonly PaymentReceiptDTO[];
  einvoices: readonly EInvoiceDTO[];
  roles?: readonly Role[];
  maskCustomerPii?: boolean;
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
  onConfirmCod?: (orderCode: string) => void;
  onSyncSePay?: () => void;
  onOpenPickingList?: (orderCode: string) => void;
  onSplitShipments?: (order: OrderDTO) => void;
  onCreateShipment?: (
    order: OrderDTO,
    payload: {
      carrier: ShippingMethod;
      warehouseCode?: string;
      weightGrams: number;
      trackingCodeOverride?: string;
    },
  ) => void;
  onDownloadShipmentLabelPdf?: (
    orderCode: string,
    shipment: OrderShipmentDTO,
  ) => void;
  onIssueEInvoice?: (
    order: OrderDTO,
    pendingDraftInvoice?: EInvoiceDTO | null,
  ) => void;
}

export function OrderDetailDrawer({
  order,
  warehouses,
  skuLookupMap,
  receipts,
  einvoices,
  roles,
  maskCustomerPii,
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
  onConfirmCod,
  onSyncSePay,
  onOpenPickingList,
  onSplitShipments,
  onCreateShipment,
  onDownloadShipmentLabelPdf,
  onIssueEInvoice,
}: OrderDetailDrawerProps) {
  const [awbCarrier, setAwbCarrier] = useState<ShippingMethod>(
    ShippingMethod.GHN,
  );
  const [awbWarehouseCode, setAwbWarehouseCode] = useState('');
  const [awbWeightGrams, setAwbWeightGrams] = useState(650);
  const [awbTrackingOverride, setAwbTrackingOverride] = useState('');

  useEffect(() => {
    if (!order) return;
    const defaultCarrier =
      order.shippingMethod && order.shippingMethod !== ShippingMethod.PICKUP
        ? order.shippingMethod
        : ShippingMethod.GHN;
    setAwbCarrier(defaultCarrier);
    setAwbWarehouseCode(
      order.items[0]?.assignedWarehouseCode ||
        warehouses[0]?.code ||
        'CENTRAL_WH',
    );
    setAwbWeightGrams(650);
    setAwbTrackingOverride('');
  }, [order?.orderCode, order, warehouses]);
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
    cls: 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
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
      Boolean(order.vatInvoiceRequested) ||
      Boolean(order.hasSoftReceipt) ||
      Boolean(order.einvoiceStatus));

  const giftBoxPhotoRequired = isGiftBoxPhotoRequired(order);
  const distinctWarehouses = getDistinctAssignedWarehouses(order);
  const needsMultiWhSplit =
    distinctWarehouses.length > 1 &&
    shipments.length < distinctWarehouses.length;
  const isPickupOrder = order.shippingMethod === ShippingMethod.PICKUP;
  const needsCodConfirm =
    order.paymentMethod === PaymentMethod.COD &&
    !order.codConfirmedAt &&
    (order.status === OrderStatus.CONFIRMED ||
      order.status === OrderStatus.AWAITING_PAYMENT);
  const canShowFulfillmentStation =
    order.status === OrderStatus.AWAITING_PAYMENT ||
    order.status === OrderStatus.CONFIRMED ||
    order.status === OrderStatus.PACKING ||
    order.status === OrderStatus.SHIPPED;
  const issuedOriginalInvoice = einvoices.find(
    (inv) =>
      inv.status !== EInvoiceStatus.REQUESTED &&
      inv.status !== EInvoiceStatus.DRAFT,
  );
  const pendingDraftInvoice =
    einvoices.find(
      (inv) =>
        inv.status === EInvoiceStatus.REQUESTED ||
        inv.status === EInvoiceStatus.DRAFT,
    ) ?? null;
  const batchByItemId = new Map<string, string>();
  for (const sh of shipments) {
    for (const si of sh.items ?? []) {
      if (si.supplierBatchCode) {
        if (si.orderItemId) batchByItemId.set(si.orderItemId, si.supplierBatchCode);
        if (si.skuId) batchByItemId.set(`sku:${si.skuId}`, si.supplierBatchCode);
      }
    }
  }

  const handleSubmitInlineAwb = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!onCreateShipment || needsMultiWhSplit) return;
    onCreateShipment(order, {
      carrier: awbCarrier,
      warehouseCode: awbWarehouseCode || undefined,
      weightGrams: Math.max(50, Number(awbWeightGrams) || 650),
      trackingCodeOverride: awbTrackingOverride.trim() || undefined,
    });
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Chi tiết đơn hàng ${order.orderCode}`}
      data-testid={`order-detail-drawer-${order.orderCode}`}
      className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-full w-full max-w-2xl flex-col bg-[var(--adm-surface)] text-[var(--adm-text)] shadow-2xl">
        {/* Drawer Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-6 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-mono text-lg font-bold text-[var(--adm-text)]">
                {order.orderCode}
              </h3>
              <span
                className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium ${badge.cls}`}
              >
                {badge.label}
              </span>
              {order.editVersion && order.editVersion > 1 ? (
                <span className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--adm-text)]">
                  Đã sửa {order.editVersion - 1} lần
                </span>
              ) : null}
            </div>
            <p className="mt-1 text-xs text-[var(--adm-text-muted)]">
              Tạo lúc {formatDateTime(order.createdAt)} · {channelLabel} ·{' '}
              {paymentLabel} · {shippingLabel}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng chi tiết đơn hàng"
            className="shrink-0 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-xs font-medium text-[var(--adm-text-muted)] hover:border-[var(--adm-text)] hover:text-[var(--adm-text)]"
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
                    className="rounded-full border border-[var(--adm-border-strong)] bg-[#FFFBEB] px-3 py-1 font-mono text-[11px] text-[#B45309] hover:bg-[var(--adm-surface-subtle)]"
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
                    className="rounded-full border border-[#15803D]/35 bg-[#ECFDF5] px-3 py-1 font-mono text-[11px] font-semibold text-[#15803D] hover:bg-[#D1FAE5]"
                  >
                    Đơn đổi mới: {order.replacementOrderCode} →
                  </button>
                ) : null}
              </div>

              {order.cancelReason ? (
                <div className="rounded-2xl border border-[#C81E1E]/35 bg-[#FEF2F2] px-4 py-2.5 text-xs text-[#C81E1E]">
                  <strong>Lý do hủy:</strong>{' '}
                  {formatCancelReasonVi(order.cancelReason)}
                </div>
              ) : null}
            </div>
          )}

          {/* Customer & Shipping Info */}
          <section className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4">
            <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
              Thông tin người nhận &amp; Giao hàng
            </h4>
            <dl className="mt-2.5 grid gap-2 sm:grid-cols-2">
              <div>
                <dt className="text-[11px] text-[var(--adm-text-muted)]">Người nhận</dt>
                <dd className="mt-0.5 font-medium text-[var(--adm-text)]">
                  {order.shippingAddress?.recipientName || '—'} ·{' '}
                  {(maskCustomerPii ??
                  (roles ? shouldMaskOrderStaffCustomerPii(roles) : false))
                    ? maskPhoneForOrderStaff(order.shippingAddress?.phone)
                    : order.shippingAddress?.phone || '—'}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] text-[var(--adm-text-muted)]">Email</dt>
                <dd className="mt-0.5 truncate text-[var(--adm-text)]">
                  {order.customerEmail || '—'}
                </dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="text-[11px] text-[var(--adm-text-muted)]">Địa chỉ giao</dt>
                <dd className="mt-0.5 text-[var(--adm-text)]">
                  {(() => {
                    const rawAddr = [
                      order.shippingAddress?.streetLine,
                      order.shippingAddress?.wardName,
                      order.shippingAddress?.districtName,
                      order.shippingAddress?.provinceName,
                    ]
                      .filter(Boolean)
                      .join(', ');
                    if (!rawAddr) return 'Nhận tại cửa hàng';
                    const shouldMask =
                      maskCustomerPii ??
                      (roles ? shouldMaskOrderStaffCustomerPii(roles) : false);
                    return shouldMask
                      ? maskStreetAddressForOrderStaff(rawAddr)
                      : rawAddr;
                  })()}
                </dd>
              </div>
              {shipments.length > 0 ? (
                <div className="sm:col-span-2">
                  <dt className="text-[11px] text-[var(--adm-text-muted)]">
                    Mã vận đơn ({shipments.length} kiện)
                  </dt>
                  <dd className="mt-1 flex flex-wrap gap-1.5">
                    {shipments.map((sh) => (
                      <span
                        key={sh.id}
                        className="inline-flex items-center gap-1.5 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-0.5 font-mono text-[11px] text-[var(--adm-text)]"
                      >
                        <span>
                          {sh.trackingCode} (
                          {SHIPPING_METHOD_LABELS[
                            sh.carrier as ShippingMethod
                          ] || sh.carrier}{' '}
                          · {formatWarehouseLabel(sh.warehouseCode, warehouses)}
                          )
                        </span>
                        {onDownloadShipmentLabelPdf ? (
                          <button
                            type="button"
                            data-testid={`drawer-awb-pdf-${sh.id}`}
                            disabled={busyAction === `awb-pdf-${sh.id}`}
                            onClick={() =>
                              onDownloadShipmentLabelPdf(order.orderCode, sh)
                            }
                            className="rounded-full bg-[#15803D] px-2 py-0 text-[9.5px] font-sans font-semibold text-white hover:opacity-90 disabled:opacity-50"
                          >
                            ↓ In tem PDF
                          </button>
                        ) : null}
                      </span>
                    ))}
                  </dd>
                </div>
              ) : null}
            </dl>
          </section>

          {/* Unified Fulfillment Station: Stage 1 Confirm -> Picking List -> Fast/Gift Pack -> Split & Inline AWB / Counter Handover */}
          {canShowFulfillmentStation ? (
            <section
              data-testid="drawer-fulfillment-station"
              className="space-y-3 rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                  Trạm Xử Lý Đơn Liền Mạch (Xác nhận → Nhặt hàng → Đóng gói → Xuất kho)
                </h4>
                {order.codConfirmedAt ? (
                  <span
                    data-testid="drawer-cod-confirmed-badge"
                    className="rounded-full border border-[#15803D]/35 bg-[#ECFDF5] px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[#15803D]"
                  >
                    ✓ Đã xác nhận COD ({formatDateTime(order.codConfirmedAt)})
                  </span>
                ) : null}
              </div>

              {/* Step 1 + Picking List + Fast Pack Quick Row */}
              <div className="flex flex-wrap items-center gap-2">
                {needsCodConfirm && onConfirmCod ? (
                  <button
                    type="button"
                    data-testid="drawer-confirm-cod-btn"
                    disabled={busyAction === `confirm-cod-${order.orderCode}`}
                    onClick={() => onConfirmCod(order.orderCode)}
                    className="whitespace-nowrap rounded-full bg-[#15803D] px-3.5 py-1.5 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                  >
                    {busyAction === `confirm-cod-${order.orderCode}`
                      ? 'Đang xác nhận COD...'
                      : '✓ Xác nhận đơn COD'}
                  </button>
                ) : null}

                {(order.status === OrderStatus.AWAITING_PAYMENT ||
                  order.paymentMethod === PaymentMethod.VIETQR) &&
                !order.paidAt &&
                onSyncSePay ? (
                  <button
                    type="button"
                    data-testid="drawer-sync-sepay-btn"
                    disabled={busyAction === 'sepay-sync'}
                    onClick={onSyncSePay}
                    className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--adm-text)] hover:border-[var(--adm-text)] disabled:opacity-50"
                  >
                    {busyAction === 'sepay-sync'
                      ? 'Đang kiểm tra SePay...'
                      : '↻ Kiểm tra giao dịch SePay'}
                  </button>
                ) : null}

                {onOpenPickingList ? (
                  <button
                    type="button"
                    data-testid="drawer-open-picking-list-btn"
                    disabled={busyAction === `pick-${order.orderCode}`}
                    onClick={() => onOpenPickingList(order.orderCode)}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--adm-text)] hover:border-[var(--adm-text)] disabled:opacity-50"
                  >
                    <PrinterIcon size={12} />
                    <span>
                      {busyAction === `pick-${order.orderCode}`
                        ? 'Đang nạp phiếu...'
                        : '1. In phiếu soạn hàng xuất kho'}
                    </span>
                  </button>
                ) : null}

                {order.status === OrderStatus.CONFIRMED &&
                !giftBoxPhotoRequired ? (
                  <button
                    type="button"
                    data-testid="drawer-fast-pack-btn"
                    disabled={busyAction === `pack-${order.orderCode}`}
                    onClick={() => onConfirmPack(order.orderCode)}
                    className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
                  >
                    {busyAction === `pack-${order.orderCode}`
                      ? 'Đang đóng gói...'
                      : '2. Đóng gói nhanh (1 chạm)'}
                  </button>
                ) : null}

                {order.status === OrderStatus.CONFIRMED ? (
                  <button
                    type="button"
                    onClick={onTogglePacking}
                    className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-3 py-1.5 text-[11px] font-medium text-[var(--adm-text)] hover:border-[var(--adm-text)]"
                  >
                    {isPackingOpen
                      ? 'Ẩn tải ảnh đóng gói'
                      : giftBoxPhotoRequired
                        ? '🎁 Tải ảnh Hộp quà (Bắt buộc)'
                        : '+ Đính kèm ảnh đóng gói (Tùy chọn)'}
                  </button>
                ) : null}
              </div>

              {/* Multi-Warehouse Split Alert */}
              {distinctWarehouses.length > 1 &&
              shipments.length < distinctWarehouses.length ? (
                <div
                  data-testid="drawer-multi-warehouse-split-alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#B45309]/40 bg-[#FFFBEB] px-3.5 py-2.5 text-[11px] text-[#B45309]"
                >
                  <span>
                    <strong>Đơn gồm {distinctWarehouses.length} kho xuất</strong> (
                    {distinctWarehouses
                      .map((code) => formatWarehouseLabel(code, warehouses))
                      .join(' · ')}
                    ) — cần tách kiện theo từng kho trước khi in tem.
                  </span>
                  {onSplitShipments ? (
                    <button
                      type="button"
                      data-testid="drawer-split-shipments-btn"
                      disabled={busyAction === `split-${order.orderCode}`}
                      onClick={() => onSplitShipments(order)}
                      className="shrink-0 whitespace-nowrap rounded-full bg-[#B45309] px-3.5 py-1 text-[10.5px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                    >
                      {busyAction === `split-${order.orderCode}`
                        ? 'Đang tách kiện...'
                        : '⇄ Tách kiện theo kho xuất'}
                    </button>
                  ) : null}
                </div>
              ) : null}

              {/* Pickup at Showroom Counter vs Inline Carrier AWB Creation */}
              {isPickupOrder &&
              (order.status === OrderStatus.CONFIRMED ||
                order.status === OrderStatus.PACKING ||
                order.status === OrderStatus.SHIPPED) ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#15803D]/35 bg-[#ECFDF5] px-3.5 py-2.5 text-[11px] text-[#15803D]">
                  <span>
                    <strong>Đơn nhận tại Showroom:</strong> Không cần tạo mã vận đơn ĐVVC.
                  </span>
                  <button
                    type="button"
                    data-testid="drawer-pickup-handover-btn"
                    disabled={busyAction === `deliver-${order.orderCode}`}
                    onClick={() => onTransitionOrder(order.orderCode, 'deliver')}
                    className="shrink-0 whitespace-nowrap rounded-full bg-[#15803D] px-3.5 py-1.5 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                  >
                    {busyAction === `deliver-${order.orderCode}`
                      ? 'Đang xác nhận...'
                      : '🏪 Sẵn sàng tại Showroom · Xác nhận khách đã nhận'}
                  </button>
                </div>
              ) : !isPickupOrder &&
                !needsMultiWhSplit &&
                onCreateShipment &&
                (order.status === OrderStatus.CONFIRMED ||
                  order.status === OrderStatus.PACKING) ? (
                <form
                  onSubmit={handleSubmitInlineAwb}
                  data-testid="drawer-inline-awb-station"
                  className="grid gap-2 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3 sm:grid-cols-4"
                >
                  <label className="text-[10.5px]">
                    <span className="text-[var(--adm-text-muted)]">Hãng vận chuyển</span>
                    <select
                      aria-label="Chọn hãng vận chuyển AWB"
                      value={awbCarrier}
                      onChange={(e) =>
                        setAwbCarrier(e.target.value as ShippingMethod)
                      }
                      className="mt-0.5 w-full rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1.5 text-xs"
                    >
                      {(
                        [
                          ShippingMethod.GHN,
                          ShippingMethod.GHTK,
                          ShippingMethod.AHAMOVE_2H,
                          ShippingMethod.VIETTEL_POST,
                        ] as const
                      ).map((c) => (
                        <option key={c} value={c}>
                          {SHIPPING_METHOD_LABELS[c]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="text-[10.5px]">
                    <span className="text-[var(--adm-text-muted)]">Kho xuất</span>
                    <select
                      aria-label="Chọn kho xuất vận đơn"
                      value={awbWarehouseCode}
                      onChange={(e) => setAwbWarehouseCode(e.target.value)}
                      className="mt-0.5 w-full rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1.5 text-xs"
                    >
                      {warehouses.map((wh) => (
                        <option key={wh.code} value={wh.code}>
                          {formatWarehouseLabel(wh.code, warehouses)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="text-[10.5px]">
                    <span className="text-[var(--adm-text-muted)]">Khối lượng (g)</span>
                    <input
                      type="number"
                      min={50}
                      max={100000}
                      value={awbWeightGrams}
                      onChange={(e) => setAwbWeightGrams(Number(e.target.value))}
                      className="mt-0.5 w-full rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1.5 font-mono text-xs tabular-nums"
                    />
                  </label>
                  <label className="text-[10.5px]">
                    <span className="text-[var(--adm-text-muted)]">Mã vận đơn tự nhập</span>
                    <input
                      type="text"
                      value={awbTrackingOverride}
                      onChange={(e) => setAwbTrackingOverride(e.target.value)}
                      placeholder="Tự sinh nếu để trống"
                      className="mt-0.5 w-full rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1.5 font-mono text-xs"
                    />
                  </label>
                  <div className="flex justify-end sm:col-span-4">
                    <button
                      type="submit"
                      data-testid="drawer-create-awb-btn"
                      disabled={busyAction === `ship-${order.orderCode}`}
                      className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
                    >
                      {busyAction === `ship-${order.orderCode}`
                        ? 'Đang tạo vận đơn & xuất kho...'
                        : '3. Tạo mã vận đơn & Xuất kho'}
                    </button>
                  </div>
                </form>
              ) : null}
            </section>
          ) : null}

          {/* Inline Pack Photo Section */}
          {(isPackingOpen || giftBoxPhotoRequired) &&
          order.status === OrderStatus.CONFIRMED ? (
            <section className="space-y-3 rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-4">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                  {giftBoxPhotoRequired
                    ? `🎁 Đóng gói Hộp quà (${FORMAT_VND(order.packagingPriceVnd)}) — Bắt buộc ảnh xác nhận`
                    : 'Đóng gói & Ảnh kiện hàng (Tùy chọn cho đơn thường)'}
                </h4>
                {!giftBoxPhotoRequired ? (
                  <button
                    type="button"
                    onClick={onTogglePacking}
                    className="text-[11px] text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]"
                  >
                    Thu gọn
                  </button>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label
                  data-testid="pack-photo-upload-btn"
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)] ${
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
                  className="min-w-[200px] flex-1 rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 font-mono text-[11px]"
                />
              </div>

              {packPhotoUploading || packPhotoProgress === 100 ? (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10.5px] text-[var(--adm-text-muted)]">
                    <span>
                      {packPhotoUploading
                        ? 'Đang kiểm định & tải ảnh lên kho...'
                        : '✓ Ảnh hộp quà đã sẵn sàng'}
                    </span>
                    <span className="font-mono tabular-nums">
                      {packPhotoProgress}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--adm-surface-subtle)]">
                    <div
                      style={{ width: `${packPhotoProgress}%` }}
                      className={`h-full rounded-full transition-all duration-300 ${
                        packPhotoProgress === 100
                          ? 'bg-[#15803D]'
                          : 'bg-[var(--adm-text)]'
                      }`}
                    />
                  </div>
                </div>
              ) : null}

              {packPhotoError ? (
                <p
                  role="alert"
                  className="rounded-lg border border-[#C81E1E]/35 bg-[#FEF2F2] px-3 py-1.5 text-[11px] text-[#C81E1E]"
                >
                  {packPhotoError}
                </p>
              ) : null}

              {packPhotoPreviewUrl || packPhotoUrl.trim() ? (
                <div className="flex items-center gap-3 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-2.5">
                  <img
                    src={packPhotoPreviewUrl || packPhotoUrl.trim()}
                    alt={`Ảnh đóng gói đơn ${order.orderCode}`}
                    data-testid="pack-photo-preview"
                    className="h-14 w-14 rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface)] object-cover"
                  />
                  <div className="min-w-0 flex-1 text-[11px]">
                    <p className="font-medium text-[var(--adm-text)]">
                      Ảnh hộp quà đóng gói
                      {packPhotoMeta
                        ? ` · ${packPhotoMeta.fileName} (${packPhotoMeta.sizeKb} KB)`
                        : ''}
                    </p>
                    <p className="mt-0.5 truncate font-mono text-[10px] text-[var(--adm-text-muted)]">
                      {packPhotoUrl.trim()}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={onResetPackPhoto}
                    className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10px] text-[var(--adm-text-muted)]"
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
                  className="rounded-full bg-[var(--adm-text)] px-5 py-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--adm-surface)] disabled:opacity-50"
                >
                  {busyAction === `pack-${order.orderCode}`
                    ? 'Đang lưu...'
                    : 'Xác nhận đã đóng gói'}
                </button>
              </div>
            </section>
          ) : null}

          {/* Order Items */}
          <section className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4">
            <div className="flex items-center justify-between">
              <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                Sản phẩm trong đơn ({order.items.length})
              </h4>
              <span className="font-mono text-sm font-bold tabular-nums text-[var(--adm-text)]">
                Tổng: {FORMAT_VND(order.totalAmountVnd)}
              </span>
            </div>

            {order.vipDiscountVnd && order.vipDiscountVnd > 0 ? (
              <p className="mt-1.5 text-[11px] text-[#15803D]">
                Chiết khấu Thành viên VIP ({order.vipDiscountPct ?? 5}%):{' '}
                <strong>-{FORMAT_VND(order.vipDiscountVnd)}</strong>
              </p>
            ) : null}
            {order.voucherCode ? (
              <p className="mt-1 text-[11px] text-[#15803D]">
                Áp dụng mã Ví ưu đãi / Voucher <strong>{order.voucherCode}</strong> (-
                {FORMAT_VND(order.voucherDiscountVnd)})
              </p>
            ) : null}

            <div className="mt-3 divide-y divide-[var(--adm-border)]">
              {order.items.map((item) => {
                const cancelledQty = item.cancelledQty ?? 0;
                const activeQty = Math.max(0, item.qty - cancelledQty);
                const inferred = resolveYaMeItemPolicy(
                  `${item.productName} ${item.skuCode ?? ''}`,
                  item.allocatedDiscountVnd && item.unitPriceVnd > 0
                    ? Math.round((item.allocatedDiscountVnd / (item.unitPriceVnd * Math.max(1, item.qty))) * 100)
                    : 5,
                );
                const wPol = item.warrantyPolicy ?? inferred.warrantyPolicy;
                const ePol = item.exchangePolicy ?? inferred.exchangePolicy;
                const batchCode =
                  item.supplierBatchCode ||
                  batchByItemId.get(item.id) ||
                  batchByItemId.get(`sku:${item.skuId}`) ||
                  null;
                return (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-3 py-2.5"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <OrderGarmentThumb
                        skuId={item.skuId}
                        skuCode={item.skuCode}
                        alt={item.productName}
                        skuLookupMap={skuLookupMap}
                      />
                      <div className="min-w-0">
                        <p className="font-medium text-[var(--adm-text)]">
                          {item.productName}{' '}
                          <span className="text-[var(--adm-text-muted)]">
                            ({cleanOrderColorName(item.colorName)} · Size{' '}
                            {item.sizeCode}) × {item.qty}
                          </span>
                        </p>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--adm-text-muted)]">
                          <span>
                            Kho xuất:{' '}
                            <strong className="font-medium text-[var(--adm-text-muted)]">
                              {formatWarehouseLabel(
                                item.assignedWarehouseCode,
                                warehouses,
                              )}
                            </strong>
                          </span>
                          <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2 py-0 text-[9.5px]">
                            {formatWarrantyPolicyVi(wPol)}
                          </span>
                          <span
                            className={`whitespace-nowrap rounded-full border px-2 py-0 text-[9.5px] ${
                              ePol === ExchangePolicy.NON_EXCHANGEABLE_HYGIENE
                                ? 'border-rose-500/35 bg-rose-500/12 text-rose-700 dark:text-rose-300'
                                : ePol ===
                                    ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY
                                  ? 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                  : 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                            }`}
                          >
                            {formatExchangePolicyVi(ePol)}
                          </span>
                          {batchCode ? (
                            <button
                              type="button"
                              data-testid={`item-batch-link-${item.id}`}
                              title={`Mở sổ cái kho theo lô ${batchCode} của đơn ${order.orderCode}`}
                              onClick={() => {
                                dispatchAdminNavigate({
                                  tab: 'inventory',
                                  subTab: 'STOCK_CARD_VALUATIONS',
                                  batchCode,
                                  orderCode: order.orderCode,
                                  searchQuery: batchCode || order.orderCode,
                                });
                              }}
                              className="whitespace-nowrap rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0 font-mono text-[9.5px] font-semibold text-emerald-700 hover:underline dark:text-emerald-300"
                            >
                              Lô: {batchCode} ↗
                            </button>
                          ) : null}
                          {cancelledQty > 0 ? (
                            <span className="font-medium text-rose-600 dark:text-rose-400">
                              · Đã hủy {cancelledQty}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <span className="whitespace-nowrap font-mono font-semibold tabular-nums text-[var(--adm-text)]">
                        {FORMAT_VND(item.netRefundableUnitVnd)}
                      </span>
                      {canEditOrder && canPrePackMutate && activeQty > 0 ? (
                        <button
                          type="button"
                          data-testid={`btn-partial-cancel-${item.id}`}
                          onClick={() => onPartialCancelItem(order, item)}
                          className="whitespace-nowrap rounded-full border border-[#C81E1E]/35 px-2.5 py-0.5 text-[10px] font-medium text-[#C81E1E] hover:bg-[#C81E1E] hover:text-white"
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
              className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4"
            >
              <h4 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                Biên lai &amp; Hóa đơn điện tử
              </h4>

              <div className="mt-3 space-y-2">
                {receipts.length === 0 && order.hasSoftReceipt ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs">
                    <span className="font-mono text-[var(--adm-text)]">
                      Biên lai điện tử{' '}
                      <strong>{order.receiptNumber ?? 'Đã phát hành'}</strong>
                    </span>
                    <span className="text-[11px] text-[var(--adm-text-muted)]">
                      Đang đồng bộ chứng từ...
                    </span>
                  </div>
                ) : null}
                {receipts.map((rc) => {
                  const rMeta =
                    RECEIPT_TYPE_META[rc.receiptType] ??
                    RECEIPT_TYPE_META[ReceiptType.PAYMENT];
                  return (
                    <div
                      key={rc.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${rMeta.lightCls}`}
                        >
                          Biên lai {rMeta.label}
                        </span>
                        <strong className="font-mono text-xs text-[var(--adm-text)]">
                          {rc.receiptNumber}
                        </strong>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          data-testid={`order-receipt-pdf-${rc.receiptNumber}`}
                          disabled={busyAction === `ord-receipt-pdf-${rc.id}`}
                          onClick={() => onDownloadReceiptPdf(rc)}
                          className="rounded-full bg-[var(--adm-text)] px-3 py-1 text-[10.5px] font-medium text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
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
                          className="rounded-full border border-[#15803D]/35 bg-[#ECFDF5] px-3 py-1 text-[10.5px] font-medium text-[#15803D]"
                        >
                          Xác thực QR ↗
                        </a>
                      </div>
                    </div>
                  );
                })}

                {einvoices.length === 0 && order.einvoiceStatus ? (() => {
                  const enrichedMeta =
                    EINVOICE_STATUS_META[order.einvoiceStatus as EInvoiceStatus] ??
                    EINVOICE_STATUS_META[EInvoiceStatus.DRAFT];
                  return (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${enrichedMeta.lightCls}`}
                        >
                          {enrichedMeta.label}
                        </span>
                        <strong className="font-mono text-xs text-[var(--adm-text)]">
                          {order.einvoiceNumber ?? 'HĐĐT'}
                        </strong>
                      </div>
                    </div>
                  );
                })() : null}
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
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] px-3 py-2"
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
                        <strong className="font-mono text-xs text-[var(--adm-text)]">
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
                            className="rounded-full bg-[#15803D] px-3 py-1 text-[10.5px] font-medium text-white hover:opacity-90 disabled:opacity-50"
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
                            className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1 text-[10.5px] font-medium text-[var(--adm-text-muted)] hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
                          >
                            ↓ XML
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}

                {order.vatInvoiceRequested && !issuedOriginalInvoice ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#B45309]/35 bg-[#FFFBEB] px-3 py-2 text-[11px] text-[#B45309]">
                    <span>
                      Khách yêu cầu xuất hóa đơn VAT
                      {order.buyerVatInfo?.taxCode
                        ? ` · MST ${order.buyerVatInfo.taxCode}`
                        : ''}
                      {order.buyerVatInfo?.companyName
                        ? ` · ${order.buyerVatInfo.companyName}`
                        : ''}
                    </span>
                    {onIssueEInvoice ? (
                      <button
                        type="button"
                        data-testid="drawer-issue-einvoice-btn"
                        onClick={() =>
                          onIssueEInvoice(order, pendingDraftInvoice)
                        }
                        className="shrink-0 whitespace-nowrap rounded-full bg-[#B45309] px-3.5 py-1 text-[10.5px] font-semibold text-white hover:opacity-90"
                      >
                        ⚡ Phát hành HĐĐT VAT (TT78)
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}
        </div>

        {/* Sticky Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-6 py-4">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid={`btn-print-invoice-${order.orderCode}`}
              onClick={() => onPrintInvoice(order)}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-1.5 text-[11px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
            >
              <PrinterIcon size={13} />
              In phiếu giao
            </button>

            {canEditOrder && canPrePackMutate ? (
              <button
                type="button"
                data-testid={`btn-edit-order-${order.orderCode}`}
                onClick={() => onEditOrder(order)}
                className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-1.5 text-[11px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
              >
                Sửa đơn
              </button>
            ) : null}

            <button
              type="button"
              data-testid={`btn-edit-history-${order.orderCode}`}
              onClick={() => onOpenEditHistory(order.orderCode)}
              className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-1.5 text-[11px] text-[var(--adm-text-muted)] hover:border-[var(--adm-text)]"
            >
              Lịch sử sửa
            </button>

            {canPrePackMutate ? (
              <button
                type="button"
                data-testid={`btn-cancel-order-${order.orderCode}`}
                onClick={() => onCancelOrder(order)}
                className="rounded-full border border-[#C81E1E]/35 bg-[var(--adm-surface)] px-3.5 py-1.5 text-[11px] font-medium text-[#C81E1E] hover:bg-[#C81E1E] hover:text-white"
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
                className="rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)] hover:opacity-90"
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
                className="rounded-full border border-[var(--adm-text)] bg-[var(--adm-surface)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
              >
                Giao vận →
              </button>
            ) : null}

            {order.status === OrderStatus.SHIPPED ? (
              <button
                type="button"
                disabled={busyAction === `deliver-${order.orderCode}`}
                onClick={() => onTransitionOrder(order.orderCode, 'deliver')}
                className="rounded-full bg-[#15803D] px-4 py-1.5 text-[11px] font-semibold text-white disabled:opacity-50"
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
                className="rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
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
