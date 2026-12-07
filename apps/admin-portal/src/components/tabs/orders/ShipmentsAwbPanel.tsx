'use client';

import { useCallback, useMemo, useState, type FormEvent } from 'react';
import {
  OrderStatus,
  ShippingMethod,
  type OrderDTO,
  type OrderShipmentDTO,
  type PickingListDTO,
  type WarehouseDto,
} from '@atelier/contracts';
import {
  adminFetch,
  adminFetchBlob,
  adminFetchText,
  triggerBlobDownload,
} from '@/lib/api-client';
import { PrinterIcon } from '../../AdminIcons';
import { PaginationBar } from '../../PaginationBar';
import { emitPortalToast } from '../../PortalToastBanner';
import { usePagination } from '@/hooks/usePagination';
import {
  COD_RECONCILIATION_STYLE,
  FORMAT_VND,
  ORDER_STATUS_STYLE,
  SHIPMENT_STATUS_STYLE,
  SHIPPING_METHOD_LABELS,
  formatDateTime,
  formatWarehouseLabel,
  getOrderShipments,
  parseRealQrSvgToDataUrl,
} from './order-utils';

export interface ShipmentsAwbPanelProps {
  orders: readonly OrderDTO[];
  warehouses: readonly WarehouseDto[];
  onRefresh: () => Promise<void>;
}

const CARRIER_OPTIONS: readonly ShippingMethod[] = [
  ShippingMethod.GHN,
  ShippingMethod.GHTK,
  ShippingMethod.AHAMOVE_2H,
  ShippingMethod.VIETTEL_POST,
  ShippingMethod.PICKUP,
];

function PickingListWarehouseGroup({
  orderCode,
  group,
}: {
  orderCode: string;
  group: PickingListDTO['warehouses'][number];
}) {
  const itemsPag = usePagination(group.items, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [orderCode, group.warehouseCode],
  });

  return (
    <div className="rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="rounded bg-[#1C1410] px-2.5 py-0.5 font-mono text-[10.5px] font-semibold text-[#EBCF8F]">
            {group.warehouseCode}
          </span>{' '}
          <strong className="text-[#1C1410]">
            {group.warehouseName || group.warehouseCode}
          </strong>
          {group.warehouseAddress ? (
            <p className="mt-0.5 text-[11px] text-[#7A6A5B]">
              {group.warehouseAddress}
            </p>
          ) : null}
        </div>
        <span className="whitespace-nowrap font-mono text-[11px] tabular-nums text-[#8A672C]">
          {group.trackingCode ? `AWB: ${group.trackingCode} · ` : ''}
          Tổng: {group.totalQty} sp
        </span>
      </div>

      <div className="mt-3 w-full overflow-x-auto">
        <table className="w-full text-left text-[11px]">
          <thead className="border-b border-[#B08A4A]/25 text-[10px] uppercase tracking-[0.1em] text-[#8A672C]">
            <tr>
              <th className="whitespace-nowrap py-2 pr-2">SKU</th>
              <th className="whitespace-nowrap py-2 pr-2">Sản phẩm</th>
              <th className="whitespace-nowrap py-2 pr-2">Vị trí kệ / Lô</th>
              <th className="whitespace-nowrap py-2 text-right">SL soạn</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#B08A4A]/15 font-mono">
            {itemsPag.paginatedItems.map((item) => {
              const fullProductText = `${item.productName} (${item.colorName} · ${item.sizeCode})`;
              return (
                <tr key={item.orderItemId}>
                  <td className="whitespace-nowrap py-2 pr-2 font-semibold tabular-nums text-[#1C1410]">
                    {item.skuCode}
                  </td>
                  <td
                    className="max-w-[260px] truncate py-2 pr-2 font-sans"
                    title={fullProductText}
                  >
                    {fullProductText}
                  </td>
                  <td className="whitespace-nowrap py-2 pr-2 text-[#5C4B41]">
                    {item.binLocation || 'Kệ chính'}
                    {item.supplierBatchCode
                      ? ` · Lô ${item.supplierBatchCode}`
                      : ''}
                  </td>
                  <td className="adm-tabular whitespace-nowrap py-2 text-right font-bold tabular-nums text-[#1C1410]">
                    {item.qty}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <PaginationBar
        compact
        page={itemsPag.page}
        pageSize={itemsPag.pageSize}
        totalItems={itemsPag.totalItems}
        onPageChange={itemsPag.setPage}
        onPageSizeChange={itemsPag.setPageSize}
        pageSizeOptions={itemsPag.pageSizeOptions}
        itemLabel="dòng soạn hàng"
        className="mt-3 rounded-xl"
      />
    </div>
  );
}

export function ShipmentsAwbPanel({
  orders,
  warehouses,
  onRefresh,
}: ShipmentsAwbPanelProps) {
  const [search, setSearch] = useState('');
  const [shipmentFilter, setShipmentFilter] = useState<
    'ALL' | 'UNSHIPPED' | 'READY' | 'IN_TRANSIT' | 'DELIVERED'
  >('ALL');
  const [detailOrderCode, setDetailOrderCode] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Ship Dialog state
  const [shippingTarget, setShippingTarget] = useState<{
    order: OrderDTO;
    shipment?: OrderShipmentDTO;
  } | null>(null);
  const [shipCarrier, setShipCarrier] = useState<ShippingMethod>(
    ShippingMethod.VIETTEL_POST,
  );
  const [shipWeightGrams, setShipWeightGrams] = useState(650);
  const [shipWarehouseCode, setShipWarehouseCode] = useState('');
  const [shipTrackingOverride, setShipTrackingOverride] = useState('');
  const [shipNote, setShipNote] = useState('');

  // Real ISO/IEC 18004 QR SVG Preview Modal state
  const [qrPreview, setQrPreview] = useState<{
    shipment: OrderShipmentDTO;
    orderCode: string;
    svgDataUrl: string;
  } | null>(null);

  // Picking List Print Modal state
  const [pickingList, setPickingList] = useState<PickingListDTO | null>(null);

  const filteredOrders = useMemo(() => {
    const q = search.trim().toLowerCase();
    return orders.filter((order) => {
      const shipments = getOrderShipments(order);
      if (shipmentFilter === 'UNSHIPPED' && shipments.length > 0) return false;
      if (
        shipmentFilter === 'READY' &&
        !shipments.some((s) => s.status === 'READY_TO_PICK')
      ) {
        return false;
      }
      if (
        shipmentFilter === 'IN_TRANSIT' &&
        !shipments.some(
          (s) => s.status === 'PICKED' || s.status === 'IN_TRANSIT',
        )
      ) {
        return false;
      }
      if (
        shipmentFilter === 'DELIVERED' &&
        !shipments.some((s) => s.status === 'DELIVERED')
      ) {
        return false;
      }
      if (!q) return true;
      const hay = [
        order.orderCode,
        order.shippingAddress?.recipientName,
        order.shippingAddress?.phone,
        ...shipments.map(
          (s) => `${s.trackingCode} ${s.warehouseCode} ${s.carrier}`,
        ),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [orders, search, shipmentFilter]);

  const ordersPag = usePagination(filteredOrders, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [search, shipmentFilter],
  });

  const detailOrder = useMemo(
    () =>
      detailOrderCode
        ? orders.find((o) => o.orderCode === detailOrderCode) ?? null
        : null,
    [orders, detailOrderCode],
  );

  const openShipDialog = (order: OrderDTO, shipment?: OrderShipmentDTO) => {
    setShippingTarget({ order, shipment });
    setShipCarrier(
      (shipment?.carrier as ShippingMethod) ||
        order.shippingMethod ||
        ShippingMethod.VIETTEL_POST,
    );
    setShipWeightGrams(shipment?.weightGrams || 650);
    setShipWarehouseCode(
      shipment?.warehouseCode ||
        order.items[0]?.assignedWarehouseCode ||
        warehouses[0]?.code ||
        'CENTRAL_WH',
    );
    setShipTrackingOverride('');
    setShipNote('');
    setFeedback(null);
  };

  const handleConfirmShip = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!shippingTarget) return;

    const { order, shipment } = shippingTarget;
    setBusyKey(`ship-${order.orderCode}`);
    setFeedback(null);

    const res = await adminFetch<unknown>(
      `/api/v1/admin/orders/${encodeURIComponent(order.orderCode)}/ship`,
      {
        method: 'POST',
        body: JSON.stringify({
          carrier: shipCarrier,
          shippingMethod: shipCarrier,
          weightGrams: Math.max(50, Number(shipWeightGrams) || 650),
          warehouseCode: shipWarehouseCode || undefined,
          trackingCodeOverride: shipTrackingOverride.trim() || undefined,
          shipmentId: shipment?.id,
          note: shipNote.trim() || undefined,
        }),
      },
    );

    if (res.ok) {
      const msg = `Đã bàn giao vận đơn đơn ${order.orderCode} qua ${SHIPPING_METHOD_LABELS[shipCarrier]} (kho ${shipWarehouseCode || 'mặc định'}).`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'GIAO VẬN ĐA KHO', message: msg });
      setShippingTarget(null);
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Giao vận đơn ${order.orderCode} thất bại.`,
      });
    }
    setBusyKey(null);
  };

  const handleSplitShipments = async (order: OrderDTO) => {
    setBusyKey(`split-${order.orderCode}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/orders/${encodeURIComponent(order.orderCode)}/split-shipments`,
      {
        method: 'POST',
        body: JSON.stringify({
          autoSplitByWarehouse: true,
          carrier: order.shippingMethod,
        }),
      },
    );
    if (res.ok) {
      const msg = `Đã tách vận đơn đa kho cho đơn ${order.orderCode}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'TÁCH VẬN ĐƠN ĐA KHO', message: msg });
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể tách vận đơn cho đơn ${order.orderCode}.`,
      });
    }
    setBusyKey(null);
  };

  const handleLoadRealQr = useCallback(
    async (orderCode: string, shipment: OrderShipmentDTO) => {
      setBusyKey(`qr-${shipment.id}`);
      setFeedback(null);
      const res = await adminFetchText(
        `/api/v1/admin/shipments/${encodeURIComponent(shipment.id)}/qr-svg`,
      );
      if (res.ok && res.data) {
        const dataUrl = parseRealQrSvgToDataUrl(res.data);
        if (dataUrl) {
          setQrPreview({ shipment, orderCode, svgDataUrl: dataUrl });
        } else {
          setFeedback({
            kind: 'error',
            message: 'Phản hồi QR ISO/IEC 18004 không chứa dữ liệu SVG hợp lệ.',
          });
        }
      } else {
        setFeedback({
          kind: 'error',
          message:
            res.error?.message ||
            `Không thể tải mã QR ISO/IEC 18004 cho vận đơn ${shipment.trackingCode}.`,
        });
      }
      setBusyKey(null);
    },
    [],
  );

  const handleDownloadAwbPdf = async (
    orderCode: string,
    shipment: OrderShipmentDTO,
  ) => {
    setBusyKey(`pdf-${shipment.id}`);
    setFeedback(null);
    const res = await adminFetchBlob(
      `/api/v1/admin/shipments/${encodeURIComponent(shipment.id)}/label-pdf`,
    );
    if (res.ok && res.data) {
      triggerBlobDownload(
        res.data,
        `AWB-${orderCode}-${shipment.trackingCode}.pdf`,
      );
      emitPortalToast({
        kind: 'success',
        title: 'TẢI PHIẾU AWB PDF',
        message: `Đã tải nhãn vận đơn thật (ISO/IEC 18004 QR) ${shipment.trackingCode}.pdf.`,
      });
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Tải AWB PDF cho vận đơn ${shipment.trackingCode} thất bại.`,
      });
    }
    setBusyKey(null);
  };

  const handleCancelShipment = async (shipment: OrderShipmentDTO) => {
    setBusyKey(`cancel-sh-${shipment.id}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/shipments/${encodeURIComponent(shipment.id)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({ reason: 'Hủy vận đơn theo yêu cầu điều phối kho' }),
      },
    );
    if (res.ok) {
      emitPortalToast({
        kind: 'info',
        title: 'HỦY VẬN ĐƠN',
        message: `Đã gửi hủy vận đơn ${shipment.trackingCode} tới ${shipment.carrier}.`,
      });
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || `Không thể hủy vận đơn ${shipment.trackingCode}.`,
      });
    }
    setBusyKey(null);
  };

  const handleOpenPickingList = async (orderCode: string) => {
    setBusyKey(`pick-${orderCode}`);
    setFeedback(null);
    const res = await adminFetch<PickingListDTO>(
      `/api/v1/admin/orders/${encodeURIComponent(orderCode)}/picking-list`,
    );
    if (res.ok && res.data) {
      setPickingList(res.data);
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Chưa thể tạo Picking List cho đơn ${orderCode}.`,
      });
    }
    setBusyKey(null);
  };

  return (
    <section
      data-testid="orders-shipments-awb-panel"
      className="overflow-hidden rounded-3xl border border-[#B08A4A]/30 bg-white"
    >
      <div className="border-b border-[#B08A4A]/20 p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              Giao vận đa kho · In nhãn PDF &amp; Phiếu nhặt hàng
            </p>
            <h3 className="font-editorial mt-1 text-2xl text-[#1C1410]">
              Giao vận &amp; Mã vận đơn ({filteredOrders.length} đơn)
            </h3>
            <p className="mt-1 text-xs text-[#7A6A5B]">
              Tách kiện theo kho, bàn giao cho hãng vận chuyển, tải nhãn dán kiện
              PDF kèm mã QR và in phiếu nhặt hàng.
            </p>
          </div>

          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm mã đơn, mã vận đơn, kho, hãng VC..."
            className="w-72 rounded-full border border-[#B08A4A]/40 bg-[#FBF7EF] px-4 py-1.5 text-xs text-[#1C1410] outline-none focus:border-[#1C1410]"
          />
        </div>

        <div className="mt-4 flex flex-wrap gap-1.5">
          {(
            [
              ['ALL', 'Tất cả'],
              ['UNSHIPPED', 'Chưa tạo vận đơn'],
              ['READY', 'Chờ lấy hàng'],
              ['IN_TRANSIT', 'Đang giao'],
              ['DELIVERED', 'Đã giao'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setShipmentFilter(key)}
              className={`rounded-full px-3 py-1 text-[11px] transition-colors ${
                shipmentFilter === key
                  ? 'bg-[#1C1410] text-[#EBCF8F]'
                  : 'border border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C4B41] hover:border-[#1C1410]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {feedback ? (
          <div
            role="status"
            className={`mt-4 rounded-2xl border px-4 py-3 text-xs ${
              feedback.kind === 'success'
                ? 'border-[#2E6B47]/35 bg-[#F2FBF6] text-[#1E4B32]'
                : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
            }`}
          >
            {feedback.message}
          </div>
        ) : null}
      </div>

      {/* Top compact pagination summary */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#B08A4A]/15 bg-[#FBF7EF]/60 px-6 py-2 text-[11px] text-[#5C4B41]">
        <span className="tabular-nums">
          {filteredOrders.length === 0
            ? 'Không có đơn giao vận nào khớp bộ lọc'
            : `Hiển thị ${ordersPag.startIndex + 1}–${ordersPag.endIndex} / tổng ${ordersPag.totalItems} đơn giao vận`}
        </span>
        {ordersPag.totalPages > 1 ? (
          <div className="flex items-center gap-1.5 tabular-nums">
            <button
              type="button"
              aria-label="Trang trước"
              disabled={ordersPag.page <= 1}
              onClick={() => ordersPag.setPage(ordersPag.page - 1)}
              className="rounded-full border border-[#B08A4A]/40 bg-white px-2.5 py-0.5 text-[11px] disabled:opacity-40"
            >
              ← Trước
            </button>
            <span className="font-mono font-semibold text-[#1C1410]">
              Trang {ordersPag.page}/{ordersPag.totalPages}
            </span>
            <button
              type="button"
              aria-label="Trang sau"
              disabled={ordersPag.page >= ordersPag.totalPages}
              onClick={() => ordersPag.setPage(ordersPag.page + 1)}
              className="rounded-full border border-[#B08A4A]/40 bg-white px-2.5 py-0.5 text-[11px] disabled:opacity-40"
            >
              Sau →
            </button>
          </div>
        ) : null}
      </div>

      {/* Compact Shipments Table */}
      <div className="w-full overflow-x-auto">
        <table className="w-full min-w-[900px] text-left text-xs">
          <thead className="border-b border-[#B08A4A]/20 bg-[#F4EBDA]/65 text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
            <tr>
              <th className="whitespace-nowrap px-5 py-3">Mã đơn</th>
              <th className="px-4 py-3">Khách nhận</th>
              <th className="px-4 py-3">Kiện hàng &amp; Mã vận đơn</th>
              <th className="whitespace-nowrap px-4 py-3 text-right">Thu hộ COD</th>
              <th className="whitespace-nowrap px-5 py-3 text-right">Thao tác</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#B08A4A]/15">
            {filteredOrders.length === 0 ? (
              <tr>
                <td
                  colSpan={5}
                  className="px-6 py-10 text-center text-xs text-[#7A6A5B]"
                >
                  Chưa có đơn hàng nào khớp bộ lọc giao vận.
                </td>
              </tr>
            ) : (
              ordersPag.paginatedItems.map((order) => {
                const shipments = getOrderShipments(order);
                const statusMeta = ORDER_STATUS_STYLE[order.status] ?? {
                  label: order.status,
                  cls: 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#1C1410]',
                };
                const canDispatchOrSplit =
                  order.status === OrderStatus.CONFIRMED ||
                  order.status === OrderStatus.PACKING ||
                  order.status === OrderStatus.SHIPPED;
                const totalCod = shipments.reduce(
                  (sum, s) => sum + (s.codCollectVnd || 0),
                  0,
                );
                const firstCodStatus = shipments[0]?.codReconciliationStatus;
                const codBadge = firstCodStatus
                  ? COD_RECONCILIATION_STYLE[firstCodStatus]
                  : null;

                return (
                  <tr key={order.id} className="hover:bg-[#FBF7EF]">
                    <td className="whitespace-nowrap px-5 py-3.5 align-top">
                      <p className="font-mono text-xs font-bold text-[#1C1410]">
                        {order.orderCode}
                      </p>
                      <span
                        className={`mt-1 inline-flex rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusMeta.cls}`}
                      >
                        {statusMeta.label}
                      </span>
                    </td>

                    <td className="px-4 py-3.5 align-top">
                      <p
                        className="max-w-[180px] truncate font-medium text-[#1C1410]"
                        title={order.shippingAddress?.recipientName || ''}
                      >
                        {order.shippingAddress?.recipientName || '—'}
                      </p>
                      <p
                        className="mt-0.5 max-w-[180px] truncate text-[11px] text-[#7A6A5B]"
                        title={`${order.shippingAddress?.phone ?? ''} · ${order.shippingAddress?.districtName ?? ''}, ${order.shippingAddress?.provinceName ?? ''}`}
                      >
                        {order.shippingAddress?.phone} ·{' '}
                        {order.shippingAddress?.provinceName}
                      </p>
                    </td>

                    <td className="px-4 py-3.5 align-top">
                      {shipments.length === 0 ? (
                        <span className="text-[11px] text-[#7A6A5B]">
                          Chưa tạo vận đơn
                        </span>
                      ) : (
                        <div className="space-y-1.5">
                          {shipments.map((sh) => {
                            const shStatus = SHIPMENT_STATUS_STYLE[sh.status] ?? {
                              label: sh.status,
                              cls: 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#1C1410]',
                            };
                            return (
                              <div
                                key={sh.id}
                                className="flex flex-wrap items-center gap-1.5"
                              >
                                <span className="font-mono text-[11px] font-bold text-[#1C1410]">
                                  {sh.trackingCode}
                                </span>
                                <span className="rounded bg-[#FBF7EF] px-1.5 py-0.5 text-[10px] text-[#8A672C]">
                                  {SHIPPING_METHOD_LABELS[
                                    sh.carrier as ShippingMethod
                                  ] || sh.carrier}
                                </span>
                                <span
                                  className={`rounded-full border px-2 py-0 text-[9.5px] font-medium ${shStatus.cls}`}
                                >
                                  {shStatus.label}
                                </span>
                                <button
                                  type="button"
                                  data-testid={`btn-qr-svg-${sh.id}`}
                                  disabled={busyKey === `qr-${sh.id}`}
                                  onClick={() =>
                                    void handleLoadRealQr(order.orderCode, sh)
                                  }
                                  className="rounded-full border border-[#B08A4A]/45 bg-white px-2 py-0.5 text-[9.5px] font-medium text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                                >
                                  QR
                                </button>
                                <button
                                  type="button"
                                  data-testid={`btn-awb-pdf-${sh.id}`}
                                  disabled={busyKey === `pdf-${sh.id}`}
                                  onClick={() =>
                                    void handleDownloadAwbPdf(
                                      order.orderCode,
                                      sh,
                                    )
                                  }
                                  className="rounded-full bg-[#1C1410] px-2 py-0.5 text-[9.5px] font-medium text-[#EBCF8F] hover:opacity-90 disabled:opacity-50"
                                >
                                  ↓ Nhãn PDF
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </td>

                    <td className="whitespace-nowrap px-4 py-3.5 text-right align-top tabular-nums">
                      {totalCod > 0 ? (
                        <>
                          <p className="font-mono font-bold text-[#8B2E2E]">
                            {FORMAT_VND(totalCod)}
                          </p>
                          {codBadge ? (
                            <span
                              className={`mt-1 inline-flex rounded-full border px-2 py-0 text-[9.5px] ${codBadge.cls}`}
                            >
                              {codBadge.label}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-[11px] text-[#7A6A5B]">
                          Không COD
                        </span>
                      )}
                    </td>

                    <td className="whitespace-nowrap px-5 py-3.5 text-right align-top">
                      <div className="inline-flex shrink-0 items-center justify-end gap-1.5">
                        <button
                          type="button"
                          data-testid={`btn-picking-list-${order.orderCode}`}
                          disabled={busyKey === `pick-${order.orderCode}`}
                          onClick={() =>
                            void handleOpenPickingList(order.orderCode)
                          }
                          className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-[#B08A4A]/50 bg-white px-2.5 py-1 text-[10.5px] font-medium text-[#1C1410] hover:bg-[#F4EBDA]"
                        >
                          <PrinterIcon size={11} />
                          Phiếu nhặt
                        </button>

                        {canDispatchOrSplit ? (
                          <>
                            <button
                              type="button"
                              data-testid={`btn-split-shipments-${order.orderCode}`}
                              disabled={busyKey === `split-${order.orderCode}`}
                              onClick={() => void handleSplitShipments(order)}
                              className="whitespace-nowrap rounded-full border border-[#8A672C] bg-[#FFF8EB] px-2.5 py-1 text-[10.5px] font-medium text-[#8A5A12] hover:bg-[#8A672C] hover:text-white disabled:opacity-50"
                            >
                              Tách kho
                            </button>
                            <button
                              type="button"
                              data-testid={`btn-ship-dialog-${order.orderCode}`}
                              onClick={() => openShipDialog(order)}
                              className="whitespace-nowrap rounded-full bg-[#1C1410] px-3 py-1 text-[10.5px] font-semibold text-[#EBCF8F]"
                            >
                              Giao vận
                            </button>
                          </>
                        ) : null}

                        {shipments.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => setDetailOrderCode(order.orderCode)}
                            className="whitespace-nowrap rounded-full border border-[#B08A4A]/45 bg-[#FBF7EF] px-2.5 py-1 text-[10.5px] font-medium text-[#1C1410] hover:border-[#1C1410]"
                          >
                            Chi tiết
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <PaginationBar
        page={ordersPag.page}
        pageSize={ordersPag.pageSize}
        totalItems={ordersPag.totalItems}
        onPageChange={ordersPag.setPage}
        onPageSizeChange={ordersPag.setPageSize}
        pageSizeOptions={ordersPag.pageSizeOptions}
        itemLabel="đơn giao vận"
      />

      {/* SHIPMENT DETAIL DRAWER (Items per box + Tracking Timeline + Cancel Box) */}
      {detailOrder ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Chi tiết vận đơn ${detailOrder.orderCode}`}
          className="fixed inset-0 z-50 flex justify-end bg-[#1C1410]/60 backdrop-blur-xs"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDetailOrderCode(null);
          }}
        >
          <div className="flex h-full w-full max-w-xl flex-col bg-[#FFFDF9] text-[#1C1410] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#B08A4A]/25 bg-[#FBF7EF] px-6 py-4">
              <div>
                <h4 className="font-mono text-base font-bold">
                  Chi tiết vận đơn · {detailOrder.orderCode}
                </h4>
                <p className="mt-0.5 text-xs text-[#7A6A5B]">
                  {detailOrder.shippingAddress?.recipientName} ·{' '}
                  {detailOrder.shippingAddress?.phone}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDetailOrderCode(null)}
                className="rounded-full border border-[#B08A4A]/40 bg-white px-3 py-1 text-xs"
              >
                Đóng ✕
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-6 text-xs">
              {getOrderShipments(detailOrder).map((sh) => {
                const shStatus = SHIPMENT_STATUS_STYLE[sh.status] ?? {
                  label: sh.status,
                  cls: 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#1C1410]',
                };
                return (
                  <div
                    key={sh.id}
                    className="rounded-2xl border border-[#B08A4A]/30 bg-white p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-sm font-bold text-[#1C1410]">
                            {sh.trackingCode}
                          </span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${shStatus.cls}`}
                          >
                            {shStatus.label}
                          </span>
                        </div>
                        <p className="mt-1 text-[11px] text-[#7A6A5B]">
                          Kho:{' '}
                          <strong>
                            {formatWarehouseLabel(sh.warehouseCode, warehouses)}
                          </strong>{' '}
                          · Hãng:{' '}
                          <strong>
                            {SHIPPING_METHOD_LABELS[
                              sh.carrier as ShippingMethod
                            ] || sh.carrier}
                          </strong>
                          {sh.weightGrams ? ` · ${sh.weightGrams}g` : ''}
                        </p>
                      </div>

                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          onClick={() => openShipDialog(detailOrder, sh)}
                          className="rounded-full border border-[#B08A4A]/45 px-2.5 py-1 text-[10.5px] text-[#8A672C] hover:bg-[#F4EBDA]"
                        >
                          Đổi hãng VC
                        </button>
                        {sh.status === 'READY_TO_PICK' ? (
                          <button
                            type="button"
                            disabled={busyKey === `cancel-sh-${sh.id}`}
                            onClick={() => void handleCancelShipment(sh)}
                            className="rounded-full border border-[#8B2E2E]/40 px-2.5 py-1 text-[10.5px] text-[#8B2E2E] hover:bg-[#8B2E2E] hover:text-white"
                          >
                            Hủy kiện
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {sh.items && sh.items.length > 0 ? (
                      <div className="mt-3 space-y-1 border-t border-[#B08A4A]/15 pt-2.5">
                        <p className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-[#8A672C]">
                          Sản phẩm trong kiện
                        </p>
                        {sh.items.map((it) => (
                          <p key={it.id} className="text-[11px] text-[#5C4B41]">
                            • {it.productName || it.skuCode || it.skuId.slice(0, 12)}
                            {it.sizeCode ? ` (Size ${it.sizeCode})` : ''} ×{' '}
                            <strong>{it.qty}</strong>
                          </p>
                        ))}
                      </div>
                    ) : null}

                    {sh.trackingEvents && sh.trackingEvents.length > 0 ? (
                      <div className="mt-3 border-t border-[#B08A4A]/15 pt-2.5">
                        <p className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-[#8A672C]">
                          Hành trình vận đơn ({sh.trackingEvents.length})
                        </p>
                        <ol className="mt-1.5 space-y-1.5 border-l-2 border-[#B08A4A]/35 pl-3">
                          {sh.trackingEvents.map((ev, idx) => (
                            <li
                              key={ev.id || `${sh.id}-ev-${idx}`}
                              className="text-[11px]"
                            >
                              <span className="font-semibold text-[#1C1410]">
                                {SHIPMENT_STATUS_STYLE[ev.status]?.label ??
                                  ev.status}
                              </span>{' '}
                              <span className="font-mono text-[10px] text-[#7A6A5B]">
                                · {formatDateTime(ev.occurredAt)}
                              </span>
                              {ev.description || ev.location ? (
                                <p className="text-[10.5px] text-[#5C4B41]">
                                  {[ev.description, ev.location]
                                    .filter(Boolean)
                                    .join(' · ')}
                                </p>
                              ) : null}
                            </li>
                          ))}
                        </ol>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {/* SHIP DIALOG */}
      {shippingTarget ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Giao vận đơn hàng"
          data-testid="admin-ship-dialog"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/75 p-4 backdrop-blur-sm"
        >
          <form
            onSubmit={handleConfirmShip}
            className="w-full max-w-lg rounded-3xl border border-[#B08A4A]/45 bg-[#FBF7EF] p-6 shadow-2xl text-xs"
          >
            <p className="ledger-eyebrow text-[#8A672C]">
              Dispatch Shipment · {shippingTarget.order.orderCode}
              {shippingTarget.shipment
                ? ` · Kiện ${shippingTarget.shipment.trackingCode}`
                : ''}
            </p>
            <h3 className="font-editorial mt-1 text-3xl text-[#1C1410]">
              Bàn giao Hãng Vận Chuyển
            </h3>

            <div className="mt-4 space-y-3">
              <label className="block">
                <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                  Hãng vận chuyển (4 Carriers + Pickup)
                </span>
                <select
                  value={shipCarrier}
                  onChange={(e) =>
                    setShipCarrier(e.target.value as ShippingMethod)
                  }
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs"
                >
                  {CARRIER_OPTIONS.map((c) => (
                    <option key={c} value={c}>
                      {SHIPPING_METHOD_LABELS[c]}
                    </option>
                  ))}
                </select>
              </label>

              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                    Khối lượng kiện (gram)
                  </span>
                  <input
                    type="number"
                    min={50}
                    max={100_000}
                    required
                    value={shipWeightGrams}
                    onChange={(e) => setShipWeightGrams(Number(e.target.value))}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono text-xs"
                  />
                </label>

                <label className="block">
                  <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                    Kho xuất hàng (Origin)
                  </span>
                  <select
                    value={shipWarehouseCode}
                    onChange={(e) => setShipWarehouseCode(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono text-xs"
                  >
                    {warehouses.map((wh) => (
                      <option key={wh.code} value={wh.code}>
                        {wh.code} · {wh.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="block">
                <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                  Mã vận đơn thủ công (trackingCodeOverride — tùy chọn)
                </span>
                <input
                  type="text"
                  value={shipTrackingOverride}
                  onChange={(e) => setShipTrackingOverride(e.target.value)}
                  placeholder="Để trống để hệ thống tự sinh qua Adapter (VD: VTP-2026-...)"
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono text-xs"
                />
              </label>

              <label className="block">
                <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                  Ghi chú giao vận
                </span>
                <input
                  type="text"
                  value={shipNote}
                  onChange={(e) => setShipNote(e.target.value)}
                  placeholder="VD: Hàng dễ nhàu, giữ phẳng hộp lụa..."
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs"
                />
              </label>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShippingTarget(null)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-[#5C4B41]"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={busyKey === `ship-${shippingTarget.order.orderCode}`}
                className="rounded-full bg-[#1C1410] px-6 py-2 font-medium uppercase tracking-[0.14em] text-[#EBCF8F] disabled:opacity-50"
              >
                {busyKey === `ship-${shippingTarget.order.orderCode}`
                  ? 'Đang bàn giao...'
                  : 'Xác nhận Giao vận'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* REAL ISO/IEC 18004 QR PREVIEW MODAL */}
      {qrPreview ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Mã QR ISO/IEC 18004 vận đơn thật"
          data-testid="real-qr-svg-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/75 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-3xl border border-[#B08A4A]/45 bg-white p-6 text-center shadow-2xl">
            <p className="ledger-eyebrow text-[#8A672C]">
              ISO/IEC 18004 QR · {qrPreview.shipment.carrier}
            </p>
            <h3 className="font-editorial mt-1 text-2xl text-[#1C1410]">
              Vận đơn {qrPreview.shipment.trackingCode}
            </h3>
            <p className="mt-0.5 font-mono text-[11px] text-[#7A6A5B]">
              Đơn {qrPreview.orderCode} · Kho {qrPreview.shipment.warehouseCode}
            </p>
            <div className="mx-auto mt-4 inline-flex rounded-2xl border border-[#EBD9B4] bg-white p-4 shadow-sm">
              <img
                src={qrPreview.svgDataUrl}
                alt={`Mã QR ISO/IEC 18004 cho vận đơn ${qrPreview.shipment.trackingCode}`}
                width={200}
                height={200}
                className="h-[200px] w-[200px] object-contain"
              />
            </div>
            <div className="mt-5 flex justify-center gap-2">
              <button
                type="button"
                onClick={() =>
                  void handleDownloadAwbPdf(
                    qrPreview.orderCode,
                    qrPreview.shipment,
                  )
                }
                className="rounded-full bg-[#1C1410] px-5 py-2 text-xs font-medium text-[#EBCF8F]"
              >
                ↓ Tải AWB PDF chuẩn in
              </button>
              <button
                type="button"
                onClick={() => setQrPreview(null)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs text-[#5C4B41]"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* PICKING LIST PRINT MODAL */}
      {pickingList ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Phiếu soạn hàng Picking List"
          data-testid="picking-list-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/75 p-4 backdrop-blur-sm"
        >
          <div className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-3xl border border-[#B08A4A]/45 bg-white p-6 shadow-2xl text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#B08A4A]/25 pb-3">
              <div>
                <p className="ledger-eyebrow text-[#8A672C]">
                  Warehouse Picking List &amp; Packing Slip
                </p>
                <h3 className="font-editorial text-3xl text-[#1C1410]">
                  Phiếu Soạn Hàng · {pickingList.orderCode}
                </h3>
                <p className="text-[11px] text-[#7A6A5B]">
                  Người nhận: {pickingList.recipientName} ·{' '}
                  {pickingList.shippingAddressSummary} · Tổng{' '}
                  <strong>{pickingList.totalItemsQty}</strong> sp
                </p>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[#1C1410] px-4 py-2 text-xs font-medium text-[#EBCF8F]"
                >
                  <PrinterIcon size={13} />
                  In Picking List
                </button>
                <button
                  type="button"
                  onClick={() => setPickingList(null)}
                  className="rounded-full border border-[#B08A4A]/40 px-3.5 py-2 text-xs text-[#5C4B41]"
                >
                  Đóng
                </button>
              </div>
            </div>

            <div className="mt-4 space-y-4">
              {pickingList.warehouses.map((group) => (
                <PickingListWarehouseGroup
                  key={group.warehouseCode}
                  orderCode={pickingList.orderCode}
                  group={group}
                />
              ))}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
