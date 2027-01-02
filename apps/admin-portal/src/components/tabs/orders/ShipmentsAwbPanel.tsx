'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import {
  OrderStatus,
  ShippingMethod,
  type OrderDTO,
  type OrderShipmentDTO,
  type PickingListDTO,
  type Role,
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
  cleanOrderColorName,
  formatDateTime,
  formatWarehouseLabel,
  getDistinctAssignedWarehouses,
  getOrderShipments,
  maskPhoneForOrderStaff,
  parseRealQrSvgToDataUrl,
  shouldMaskOrderStaffCustomerPii,
} from './order-utils';
import type { HumanSkuDisplayMeta } from '../procurement/procurement-utils';
import { OrderGarmentThumb } from './OrderGarmentThumb';

export interface ShipmentsAwbPanelProps {
  orders: readonly OrderDTO[];
  warehouses: readonly WarehouseDto[];
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta> | null;
  compactHeader?: boolean;
  roles?: readonly Role[];
  maskCustomerPii?: boolean;
  initialSearch?: string;
  onRefresh: () => Promise<void>;
}

const CARRIER_OPTIONS: readonly ShippingMethod[] = [
  ShippingMethod.GHN,
  ShippingMethod.GHTK,
  ShippingMethod.AHAMOVE_2H,
  ShippingMethod.VIETTEL_POST,
];

function PickingListWarehouseGroup({
  orderCode,
  group,
  warehouses,
  skuLookupMap,
}: {
  orderCode: string;
  group: PickingListDTO['warehouses'][number];
  warehouses?: readonly WarehouseDto[];
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta> | null;
}) {
  const itemsPag = usePagination(group.items, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [orderCode, group.warehouseCode],
  });

  return (
    <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <strong className="text-xs font-semibold text-[var(--adm-text)]">
            {group.warehouseName ||
              formatWarehouseLabel(group.warehouseCode, warehouses)}
          </strong>
          {group.warehouseAddress ? (
            <p className="mt-0.5 text-[11px] text-[var(--adm-text-muted)]">
              {group.warehouseAddress}
            </p>
          ) : null}
        </div>
        <span className="whitespace-nowrap font-mono text-[11px] tabular-nums text-[var(--adm-text)]">
          {group.trackingCode ? `Vận đơn: ${group.trackingCode} · ` : ''}
          Tổng: {group.totalQty} sp
        </span>
      </div>

      <div className="mt-3 overflow-x-auto w-full">
        <table className="w-full text-left text-[11px]">
          <thead className="border-b border-[var(--adm-border)] text-[10px] uppercase tracking-[0.1em] text-[var(--adm-text-muted)]">
            <tr>
              <th className="whitespace-nowrap py-2 pr-2">Sản phẩm &amp; SKU</th>
              <th className="whitespace-nowrap py-2 pr-2">Vị trí kệ / Lô</th>
              <th className="whitespace-nowrap py-2 text-right">SL soạn</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--adm-border)] font-mono">
            {itemsPag.paginatedItems.map((item) => {
              const cleanColor = cleanOrderColorName(item.colorName);
              const fullProductText = `${item.productName} (${cleanColor} · ${item.sizeCode})`;
              return (
                <tr key={item.orderItemId}>
                  <td className="py-2 pr-2 font-sans">
                    <div className="flex items-center gap-2.5">
                      <OrderGarmentThumb
                        skuId={item.skuId}
                        skuCode={item.skuCode}
                        alt={item.productName}
                        skuLookupMap={skuLookupMap}
                      />
                      <div className="min-w-0">
                        <p
                          className="max-w-[260px] truncate font-medium text-[var(--adm-text)]"
                          title={fullProductText}
                        >
                          {item.productName}
                        </p>
                        <p className="whitespace-nowrap font-mono text-[10.5px] tabular-nums text-[var(--adm-text-muted)]">
                          {cleanColor} · Cỡ {item.sizeCode} · {item.skuCode}
                        </p>
                      </div>
                    </div>
                  </td>
                  <td className="whitespace-nowrap py-2 pr-2 text-[var(--adm-text-muted)]">
                    {item.binLocation || 'Kệ chính'}
                    {item.supplierBatchCode
                      ? ` · Lô ${item.supplierBatchCode}`
                      : ''}
                  </td>
                  <td className="adm-tabular whitespace-nowrap py-2 text-right font-bold tabular-nums text-[var(--adm-text)]">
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

export function PickingListPrintModal({
  pickingList,
  warehouses,
  skuLookupMap,
  onClose,
}: {
  pickingList: PickingListDTO | null;
  warehouses?: readonly WarehouseDto[];
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta> | null;
  onClose: () => void;
}) {
  if (!pickingList) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Phiếu soạn hàng xuất kho"
      data-testid="picking-list-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
    >
      <div className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-6 shadow-2xl text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] pb-3">
          <div>
            <p className="ledger-eyebrow text-[var(--adm-text-muted)]">
              Phiếu soạn hàng xuất kho
            </p>
            <h3 className="font-editorial text-2xl text-[var(--adm-text)]">
              Phiếu Soạn Hàng · {pickingList.orderCode}
            </h3>
            <p className="text-[11px] text-[var(--adm-text-muted)]">
              Người nhận: {pickingList.recipientName} ·{' '}
              {pickingList.shippingAddressSummary} · Tổng{' '}
              <strong>{pickingList.totalItemsQty}</strong> sp
            </p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-medium text-[var(--adm-surface)]"
            >
              <PrinterIcon size={13} />
              In phiếu soạn hàng
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-full border border-[var(--adm-border-strong)] px-3.5 py-2 text-xs text-[var(--adm-text-muted)]"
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
              warehouses={warehouses}
              skuLookupMap={skuLookupMap}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

export function ShipmentsAwbPanel({
  orders,
  warehouses,
  skuLookupMap,
  compactHeader = false,
  roles,
  maskCustomerPii,
  initialSearch,
  onRefresh,
}: ShipmentsAwbPanelProps) {
  const shouldMaskPii =
    maskCustomerPii ?? (roles ? shouldMaskOrderStaffCustomerPii(roles) : false);
  const [search, setSearch] = useState(initialSearch ?? '');
  const [selectedOrderCodes, setSelectedOrderCodes] = useState<string[]>([]);
  const [shipmentFilter, setShipmentFilter] = useState<
    'ALL' | 'UNSHIPPED' | 'READY' | 'IN_TRANSIT' | 'DELIVERED'
  >('ALL');

  useEffect(() => {
    if (initialSearch !== undefined) {
      setSearch(initialSearch);
    }
  }, [initialSearch]);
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
    const rawCarrier =
      (shipment?.carrier as ShippingMethod) || order.shippingMethod;
    setShipCarrier(
      rawCarrier && rawCarrier !== ShippingMethod.PICKUP
        ? rawCarrier
        : ShippingMethod.VIETTEL_POST,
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

  const handleConfirmPickupHandover = async (order: OrderDTO) => {
    setBusyKey(`pickup-${order.orderCode}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/orders/${encodeURIComponent(order.orderCode)}/deliver`,
      {
        method: 'POST',
        body: JSON.stringify({
          note: 'Khách đã nhận hàng trực tiếp tại cửa hàng',
        }),
      },
    );
    setBusyKey(null);
    if (res.ok) {
      const msg = `Đã xác nhận khách nhận hàng trực tiếp tại cửa hàng cho đơn ${order.orderCode}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'BÀN GIAO TẠI CỬA HÀNG',
        message: msg,
      });
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể xác nhận bàn giao tại quầy cho đơn ${order.orderCode}.`,
      });
    }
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
      const msg = `Đã bàn giao vận đơn đơn ${order.orderCode} qua ${SHIPPING_METHOD_LABELS[shipCarrier]} (${formatWarehouseLabel(shipWarehouseCode, warehouses)}).`;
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
            message: 'Dữ liệu mã QR vận đơn không hợp lệ.',
          });
        }
      } else {
        setFeedback({
          kind: 'error',
          message:
            res.error?.message ||
            `Không thể tải mã QR cho vận đơn ${shipment.trackingCode}.`,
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
        `Van-don-${orderCode}-${shipment.trackingCode}.pdf`,
      );
      emitPortalToast({
        kind: 'success',
        title: 'TẢI NHÃN VẬN ĐƠN PDF',
        message: `Đã tải nhãn vận đơn kèm mã QR ${shipment.trackingCode}.pdf.`,
      });
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Tải nhãn vận đơn PDF cho kiện ${shipment.trackingCode} thất bại.`,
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
        message: `Đã gửi yêu cầu hủy vận đơn ${shipment.trackingCode} tới ${SHIPPING_METHOD_LABELS[shipment.carrier as ShippingMethod] || shipment.carrier}.`,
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
          `Chưa thể tạo phiếu soạn hàng cho đơn ${orderCode}.`,
      });
    }
    setBusyKey(null);
  };

  const selectedShipmentOrders = useMemo(
    () => orders.filter((o) => selectedOrderCodes.includes(o.orderCode)),
    [orders, selectedOrderCodes],
  );

  const eligibleBulkAwbOrders = useMemo(
    () =>
      selectedShipmentOrders.filter((order) => {
        if (order.shippingMethod === ShippingMethod.PICKUP) return false;
        if (
          order.status !== OrderStatus.CONFIRMED &&
          order.status !== OrderStatus.PACKING
        ) {
          return false;
        }
        const shipments = getOrderShipments(order);
        const distinctWhs = getDistinctAssignedWarehouses(order);
        if (distinctWhs.length > 1 && shipments.length < distinctWhs.length) {
          return false;
        }
        return shipments.length === 0;
      }),
    [selectedShipmentOrders],
  );

  const allPageRowsSelected =
    ordersPag.paginatedItems.length > 0 &&
    ordersPag.paginatedItems.every((o) =>
      selectedOrderCodes.includes(o.orderCode),
    );

  const togglePageSelection = () => {
    const pageCodes = ordersPag.paginatedItems.map((o) => o.orderCode);
    if (allPageRowsSelected) {
      setSelectedOrderCodes((prev) =>
        prev.filter((c) => !pageCodes.includes(c)),
      );
    } else {
      setSelectedOrderCodes((prev) =>
        Array.from(new Set([...prev, ...pageCodes])),
      );
    }
  };

  const toggleSingleOrderSelection = (orderCode: string) => {
    setSelectedOrderCodes((prev) =>
      prev.includes(orderCode)
        ? prev.filter((c) => c !== orderCode)
        : [...prev, orderCode],
    );
  };

  const handleBulkCreateAwb = async () => {
    if (eligibleBulkAwbOrders.length === 0) return;
    setBusyKey('bulk-awb');
    setFeedback(null);
    let okCount = 0;
    const defaultWh = warehouses[0]?.code || 'CENTRAL_WH';
    for (const ord of eligibleBulkAwbOrders) {
      const carrier =
        ord.shippingMethod && ord.shippingMethod !== ShippingMethod.PICKUP
          ? ord.shippingMethod
          : ShippingMethod.GHN;
      const whCode = ord.items[0]?.assignedWarehouseCode || defaultWh;
      const res = await adminFetch<unknown>(
        `/api/v1/admin/orders/${encodeURIComponent(ord.orderCode)}/ship`,
        {
          method: 'POST',
          body: JSON.stringify({
            carrier,
            shippingMethod: carrier,
            weightGrams: 650,
            warehouseCode: whCode,
          }),
        },
      );
      if (res.ok) okCount += 1;
    }
    setBusyKey(null);
    if (okCount > 0) {
      const skipped = selectedShipmentOrders.length - okCount;
      const msg =
        skipped > 0
          ? `Đã tạo mã vận đơn hàng loạt cho ${okCount} đơn (bỏ qua ${skipped} đơn đa kho chưa tách / đã có vận đơn / nhận tại quầy).`
          : `Đã tạo mã vận đơn hàng loạt thành công cho ${okCount} đơn giao vận.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'TẠO VẬN ĐƠN HÀNG LOẠT',
        message: msg,
      });
      setSelectedOrderCodes([]);
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          'Không thể tạo vận đơn hàng loạt. Vui lòng kiểm tra trạng thái đơn và tồn kho xuất.',
      });
    }
  };

  const handleBulkOpenPickingList = async () => {
    if (selectedShipmentOrders.length === 0) return;
    setBusyKey('bulk-picking');
    setFeedback(null);
    const responses = await Promise.all(
      selectedShipmentOrders.map((ord) =>
        adminFetch<PickingListDTO>(
          `/api/v1/admin/orders/${encodeURIComponent(ord.orderCode)}/picking-list`,
        ),
      ),
    );
    setBusyKey(null);
    const validLists = responses
      .filter((r): r is typeof r & { data: PickingListDTO } =>
        Boolean(r.ok && r.data),
      )
      .map((r) => r.data);
    if (validLists.length === 0) {
      setFeedback({
        kind: 'error',
        message: 'Chưa thể nạp phiếu nhặt hàng gộp cho các đơn đã chọn.',
      });
      return;
    }
    if (validLists.length === 1) {
      setPickingList(validLists[0]!);
      return;
    }
    const whMap = new Map<
      string,
      PickingListDTO['warehouses'][number]
    >();
    let totalItemsQty = 0;
    for (const pl of validLists) {
      totalItemsQty += pl.totalItemsQty || 0;
      for (const wh of pl.warehouses) {
        const existing = whMap.get(wh.warehouseCode);
        const annotatedItems = wh.items.map((it) => ({
          ...it,
          orderItemId: `${pl.orderCode}-${it.orderItemId}`,
          productName: `[${pl.orderCode}] ${it.productName}`,
        }));
        if (existing) {
          existing.items = [...existing.items, ...annotatedItems];
          existing.totalQty += wh.totalQty;
        } else {
          whMap.set(wh.warehouseCode, {
            ...wh,
            trackingCode: null,
            items: annotatedItems,
          });
        }
      }
    }
    setPickingList({
      ...validLists[0]!,
      orderCode: `GỘP ${validLists.length} ĐƠN`,
      generatedAt: new Date().toISOString(),
      recipientName: `${validLists.length} khách nhận (${validLists
        .slice(0, 3)
        .map((l) => l.orderCode)
        .join(', ')}${validLists.length > 3 ? '...' : ''})`,
      shippingAddressSummary: 'Phiếu nhặt hàng gộp theo kho xuất',
      totalItemsQty,
      warehouses: Array.from(whMap.values()),
    });
  };

  return (
    <section
      data-testid="orders-shipments-awb-panel"
      className="overflow-hidden rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)]"
    >
      <div className="border-b border-[var(--adm-border)] px-5 py-4">
        {!compactHeader ? (
          <div className="mb-3 flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="ledger-eyebrow text-[var(--adm-text-muted)]">
                Giao vận đa kho · In nhãn PDF &amp; Phiếu nhặt hàng
              </p>
              <h3 className="font-editorial mt-1 text-2xl text-[var(--adm-text)]">
                Giao vận &amp; Mã vận đơn ({filteredOrders.length} đơn)
              </h3>
              <p className="mt-1 text-xs text-[var(--adm-text-muted)]">
                Tách kiện theo kho, bàn giao cho hãng vận chuyển, tải nhãn dán kiện
                PDF kèm mã QR và in phiếu nhặt hàng.
              </p>
            </div>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm mã đơn, mã vận đơn, kho, hãng vận chuyển..."
            className="w-72 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-1.5 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
          />

          <div className="flex flex-wrap gap-1.5">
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
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:border-[var(--adm-text)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {feedback ? (
          <div
            role="status"
            className={`mt-3 rounded-2xl border px-4 py-2.5 text-xs ${
              feedback.kind === 'success'
                ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                : 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300'
            }`}
          >
            {feedback.message}
          </div>
        ) : null}
      </div>

      {selectedOrderCodes.length > 0 ? (
        <div
          data-testid="shipments-bulk-action-bar"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] bg-blue-500/12 px-5 py-2.5 text-xs text-blue-700 dark:text-blue-300"
        >
          <span className="font-medium">
            Đã chọn <strong>{selectedOrderCodes.length}</strong> đơn giao vận
            {eligibleBulkAwbOrders.length < selectedOrderCodes.length
              ? ` (${eligibleBulkAwbOrders.length} đơn một kho sẵn sàng tạo vận đơn ngay)`
              : ''}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="btn-bulk-picking-list"
              disabled={busyKey === 'bulk-picking'}
              onClick={() => void handleBulkOpenPickingList()}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-blue-500/40 bg-[var(--adm-surface)] px-3.5 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-600 hover:text-white disabled:opacity-50 dark:text-blue-300"
            >
              <PrinterIcon size={12} />
              {busyKey === 'bulk-picking'
                ? 'Đang gộp phiếu...'
                : `In phiếu nhặt gộp (${selectedOrderCodes.length})`}
            </button>
            <button
              type="button"
              data-testid="btn-bulk-create-awb"
              disabled={
                eligibleBulkAwbOrders.length === 0 || busyKey === 'bulk-awb'
              }
              onClick={() => void handleBulkCreateAwb()}
              className="whitespace-nowrap rounded-full bg-[#15803D] px-3.5 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-45"
            >
              {busyKey === 'bulk-awb'
                ? 'Đang tạo vận đơn...'
                : `Tạo vận đơn hàng loạt (${eligibleBulkAwbOrders.length})`}
            </button>
            <button
              type="button"
              onClick={() => setSelectedOrderCodes([])}
              className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-[11px] text-[var(--adm-text-muted)]"
            >
              Bỏ chọn
            </button>
          </div>
        </div>
      ) : null}

      {/* Compact Shipments Table */}
      <div className="overflow-x-auto w-full">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
            <tr>
              <th className="w-9 px-3 py-3">
                <input
                  type="checkbox"
                  aria-label="Chọn tất cả đơn giao vận trên trang"
                  checked={allPageRowsSelected}
                  onChange={togglePageSelection}
                  className="h-3.5 w-3.5 accent-[var(--adm-text)]"
                />
              </th>
              <th className="whitespace-nowrap px-3 py-3">Đơn &amp; Sản phẩm</th>
              <th className="px-3 py-3">Khách nhận</th>
              <th className="px-3 py-3">Kiện hàng &amp; Mã vận đơn</th>
              <th className="whitespace-nowrap px-3 py-3 text-right">Thu hộ COD</th>
              <th className="whitespace-nowrap px-4 py-3 text-right">Thao tác</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--adm-border)]">
            {filteredOrders.length === 0 ? (
              <tr>
                <td
                  colSpan={6}
                  className="px-6 py-10 text-center text-xs text-[var(--adm-text-muted)]"
                >
                  Chưa có đơn hàng nào khớp bộ lọc giao vận.
                </td>
              </tr>
            ) : (
              ordersPag.paginatedItems.map((order) => {
                const shipments = getOrderShipments(order);
                const distinctWarehouses = getDistinctAssignedWarehouses(order);
                const needsMultiWhSplit =
                  distinctWarehouses.length > 1 &&
                  shipments.length < distinctWarehouses.length;
                const isCounterPickup =
                  order.shippingMethod === ShippingMethod.PICKUP;
                const statusMeta = ORDER_STATUS_STYLE[order.status] ?? {
                  label: order.status,
                  cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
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
                const firstItem = order.items[0];
                const extraItems = Math.max(0, order.items.length - 1);

                return (
                  <tr key={order.id} className="hover:bg-[var(--adm-surface-subtle)]">
                    <td className="w-9 px-3 py-3 align-top">
                      <input
                        type="checkbox"
                        aria-label={`Chọn đơn giao vận ${order.orderCode}`}
                        checked={selectedOrderCodes.includes(order.orderCode)}
                        onChange={() =>
                          toggleSingleOrderSelection(order.orderCode)
                        }
                        className="mt-0.5 h-3.5 w-3.5 accent-[var(--adm-text)]"
                      />
                    </td>
                    <td className="px-3 py-3 align-top">
                      <div className="flex items-start gap-2.5">
                        <OrderGarmentThumb
                          skuId={firstItem?.skuId}
                          skuCode={firstItem?.skuCode}
                          fallbackImageUrl={firstItem?.imageUrl}
                          alt={firstItem?.productName}
                          skuLookupMap={skuLookupMap}
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="whitespace-nowrap font-mono text-xs font-bold tabular-nums text-[var(--adm-text)]">
                              {order.orderCode}
                            </span>
                            <span
                              className={`whitespace-nowrap inline-flex rounded-full border px-2 py-0.5 text-[10px] font-medium tabular-nums ${statusMeta.cls}`}
                            >
                              {statusMeta.label}
                            </span>
                          </div>
                          {firstItem ? (
                            <>
                              <p
                                className="mt-0.5 max-w-[190px] truncate text-[11px] font-medium text-[var(--adm-text)]"
                                title={`${firstItem.productName} (${cleanOrderColorName(firstItem.colorName)} · Cỡ ${firstItem.sizeCode})`}
                              >
                                {firstItem.productName}
                              </p>
                              <p className="max-w-[190px] truncate font-mono text-[10px] tabular-nums text-[var(--adm-text-muted)]">
                                {cleanOrderColorName(firstItem.colorName)} · Cỡ{' '}
                                {firstItem.sizeCode} · {firstItem.skuCode}
                                {extraItems > 0 ? ` (+${extraItems})` : ''}
                              </p>
                            </>
                          ) : null}
                        </div>
                      </div>
                    </td>

                    <td className="px-3 py-3 align-top">
                      <p
                        className="max-w-[165px] truncate font-medium text-[var(--adm-text)]"
                        title={order.shippingAddress?.recipientName || ''}
                      >
                        {order.shippingAddress?.recipientName || '—'}
                      </p>
                      <p
                        className="mt-0.5 max-w-[165px] truncate text-[11px] text-[var(--adm-text-muted)]"
                        title={`${shouldMaskPii ? maskPhoneForOrderStaff(order.shippingAddress?.phone) : (order.shippingAddress?.phone ?? '')} · ${order.shippingAddress?.districtName ?? ''}, ${order.shippingAddress?.provinceName ?? ''}`}
                      >
                        {shouldMaskPii
                          ? maskPhoneForOrderStaff(order.shippingAddress?.phone)
                          : order.shippingAddress?.phone || '—'}{' '}
                        · {order.shippingAddress?.provinceName}
                      </p>
                    </td>

                    <td className="px-3 py-3 align-top">
                      {needsMultiWhSplit ? (
                        <div
                          data-testid={`awb-multi-wh-warning-${order.orderCode}`}
                          className="mb-1.5 rounded-lg border border-amber-500/35 bg-amber-500/15 px-2.5 py-1 text-[10.5px] font-medium text-amber-800 dark:text-amber-300"
                        >
                          Đơn thuộc {distinctWarehouses.length} kho (
                          {distinctWarehouses
                            .map((code) => formatWarehouseLabel(code, warehouses))
                            .join(' + ')}
                          ) — cần bấm <strong>Tách kho</strong> trước khi tạo vận đơn!
                        </div>
                      ) : null}
                      {shipments.length === 0 ? (
                        <span className="text-[11px] text-[var(--adm-text-muted)]">
                          {isCounterPickup
                            ? 'Nhận trực tiếp tại cửa hàng (không qua hãng vận chuyển)'
                            : 'Chưa tạo vận đơn'}
                        </span>
                      ) : (
                        <div className="space-y-1.5">
                          {shipments.map((sh) => {
                            const shStatus = SHIPMENT_STATUS_STYLE[sh.status] ?? {
                              label: sh.status,
                              cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
                            };
                            return (
                              <div
                                key={sh.id}
                                className="flex flex-wrap items-center gap-1.5"
                              >
                                <span className="whitespace-nowrap font-mono text-[11px] font-bold tabular-nums text-[var(--adm-text)]">
                                  {sh.trackingCode}
                                </span>
                                <span className="whitespace-nowrap rounded bg-[var(--adm-surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--adm-text)]">
                                  {SHIPPING_METHOD_LABELS[
                                    sh.carrier as ShippingMethod
                                  ] || sh.carrier}
                                </span>
                                <span
                                  className={`whitespace-nowrap rounded-full border px-2 py-0 text-[9.5px] font-medium tabular-nums ${shStatus.cls}`}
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
                                  className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-0.5 text-[9.5px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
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
                                  className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2 py-0.5 text-[9.5px] font-medium text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
                                >
                                  ↓ Nhãn PDF
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </td>

                    <td className="whitespace-nowrap px-3 py-3 text-right align-top tabular-nums">
                      {totalCod > 0 ? (
                        <>
                          <p className="font-mono font-bold text-rose-600 dark:text-rose-400">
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
                        <span className="text-[11px] text-[var(--adm-text-muted)]">
                          Không COD
                        </span>
                      )}
                    </td>

                    <td className="whitespace-nowrap px-4 py-3 text-right align-top">
                      <div className="inline-flex shrink-0 items-center justify-end gap-1.5">
                        <button
                          type="button"
                          data-testid={`btn-picking-list-${order.orderCode}`}
                          disabled={busyKey === `pick-${order.orderCode}`}
                          onClick={() =>
                            void handleOpenPickingList(order.orderCode)
                          }
                          className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                        >
                          <PrinterIcon size={11} />
                          Phiếu nhặt
                        </button>

                        {canDispatchOrSplit ? (
                          isCounterPickup ? (
                            <button
                              type="button"
                              data-testid={`btn-pickup-handover-${order.orderCode}`}
                              disabled={busyKey === `pickup-${order.orderCode}`}
                              onClick={() =>
                                void handleConfirmPickupHandover(order)
                              }
                              className="whitespace-nowrap rounded-full bg-[#15803D] px-3 py-1 text-[10.5px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                            >
                              ✓ Khách nhận tại quầy
                            </button>
                          ) : (
                            <>
                              {distinctWarehouses.length > 1 ? (
                                <button
                                  type="button"
                                  data-testid={`btn-split-shipments-${order.orderCode}`}
                                  disabled={busyKey === `split-${order.orderCode}`}
                                  onClick={() => void handleSplitShipments(order)}
                                  className={`whitespace-nowrap rounded-full border px-2.5 py-1 text-[10.5px] font-semibold hover:opacity-90 disabled:opacity-50 ${
                                    needsMultiWhSplit
                                      ? 'border-amber-600 bg-amber-600 text-white'
                                      : 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                  }`}
                                >
                                  ⇄ Tách kho ({distinctWarehouses.length})
                                </button>
                              ) : null}
                              <button
                                type="button"
                                data-testid={`btn-ship-dialog-${order.orderCode}`}
                                onClick={() => openShipDialog(order)}
                                className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-3 py-1 text-[10.5px] font-semibold text-[var(--adm-surface)]"
                              >
                                Tạo vận đơn
                              </button>
                            </>
                          )
                        ) : null}

                        {shipments.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => setDetailOrderCode(order.orderCode)}
                            className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--adm-text)] hover:border-[var(--adm-text)]"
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
          className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDetailOrderCode(null);
          }}
        >
          <div className="flex h-full w-full max-w-xl flex-col bg-[var(--adm-surface)] text-[var(--adm-text)] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-6 py-4">
              <div>
                <h4 className="font-mono text-base font-bold">
                  Chi tiết vận đơn · {detailOrder.orderCode}
                </h4>
                <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
                  {detailOrder.shippingAddress?.recipientName} ·{' '}
                  {shouldMaskPii
                    ? maskPhoneForOrderStaff(detailOrder.shippingAddress?.phone)
                    : detailOrder.shippingAddress?.phone || '—'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDetailOrderCode(null)}
                className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-xs"
              >
                Đóng ✕
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-6 text-xs">
              {getOrderShipments(detailOrder).map((sh) => {
                const shStatus = SHIPMENT_STATUS_STYLE[sh.status] ?? {
                  label: sh.status,
                  cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
                };
                return (
                  <div
                    key={sh.id}
                    className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-sm font-bold text-[var(--adm-text)]">
                            {sh.trackingCode}
                          </span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${shStatus.cls}`}
                          >
                            {shStatus.label}
                          </span>
                        </div>
                        <p className="mt-1 text-[11px] text-[var(--adm-text-muted)]">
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
                          className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                        >
                          Đổi hãng VC
                        </button>
                        {sh.status === 'READY_TO_PICK' ? (
                          <button
                            type="button"
                            disabled={busyKey === `cancel-sh-${sh.id}`}
                            onClick={() => void handleCancelShipment(sh)}
                            className="rounded-full border border-[#C81E1E]/35 px-2.5 py-1 text-[10.5px] text-[#C81E1E] hover:bg-[#C81E1E] hover:text-white"
                          >
                            Hủy kiện
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {sh.items && sh.items.length > 0 ? (
                      <div className="mt-3 space-y-2 border-t border-[var(--adm-border)] pt-2.5">
                        <p className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                          Sản phẩm trong kiện
                        </p>
                        {sh.items.map((it) => (
                          <div
                            key={it.id}
                            className="flex items-center gap-2.5 text-[11px]"
                          >
                            <OrderGarmentThumb
                              skuId={it.skuId}
                              skuCode={it.skuCode}
                              alt={it.productName}
                              skuLookupMap={skuLookupMap}
                            />
                            <div className="min-w-0">
                              <p className="truncate font-medium text-[var(--adm-text)]">
                                {it.productName || it.skuCode || it.skuId.slice(0, 12)}
                              </p>
                              <p className="font-mono text-[10.5px] text-[var(--adm-text-muted)]">
                                {it.skuCode || '—'}
                                {it.sizeCode ? ` · Cỡ ${it.sizeCode}` : ''} ×{' '}
                                <strong>{it.qty}</strong>
                              </p>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : null}

                    {sh.trackingEvents && sh.trackingEvents.length > 0 ? (
                      <div className="mt-3 border-t border-[var(--adm-border)] pt-2.5">
                        <p className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                          Hành trình vận đơn ({sh.trackingEvents.length})
                        </p>
                        <ol className="mt-1.5 space-y-1.5 border-l-2 border-[var(--adm-border-strong)] pl-3">
                          {sh.trackingEvents.map((ev, idx) => (
                            <li
                              key={ev.id || `${sh.id}-ev-${idx}`}
                              className="text-[11px]"
                            >
                              <span className="font-semibold text-[var(--adm-text)]">
                                {SHIPMENT_STATUS_STYLE[ev.status]?.label ??
                                  ev.status}
                              </span>{' '}
                              <span className="font-mono text-[10px] text-[var(--adm-text-muted)]">
                                · {formatDateTime(ev.occurredAt)}
                              </span>
                              {ev.description || ev.location ? (
                                <p className="text-[10.5px] text-[var(--adm-text-muted)]">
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
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <form
            onSubmit={handleConfirmShip}
            className="w-full max-w-lg rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-6 shadow-2xl text-xs"
          >
            <p className="ledger-eyebrow text-[var(--adm-text-muted)]">
              Xuất kho bàn giao vận chuyển · {shippingTarget.order.orderCode}
              {shippingTarget.shipment
                ? ` · Kiện ${shippingTarget.shipment.trackingCode}`
                : ''}
            </p>
            <h3 className="font-editorial mt-1 text-2xl text-[var(--adm-text)]">
              Bàn giao Hãng Vận Chuyển
            </h3>

            <div className="mt-4 space-y-3">
              <label className="block">
                <span className="font-medium text-[var(--adm-text)]">
                  Đơn vị vận chuyển
                </span>
                <select
                  value={shipCarrier}
                  onChange={(e) =>
                    setShipCarrier(e.target.value as ShippingMethod)
                  }
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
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
                  <span className="font-medium text-[var(--adm-text)]">
                    Khối lượng kiện (g)
                  </span>
                  <input
                    type="number"
                    min={50}
                    max={100_000}
                    required
                    value={shipWeightGrams}
                    onChange={(e) => setShipWeightGrams(Number(e.target.value))}
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs"
                  />
                </label>

                <label className="block">
                  <span className="font-medium text-[var(--adm-text)]">
                    Kho xuất hàng
                  </span>
                  <select
                    value={shipWarehouseCode}
                    onChange={(e) => setShipWarehouseCode(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
                  >
                    {warehouses.map((wh) => (
                      <option key={wh.code} value={wh.code}>
                        {formatWarehouseLabel(wh.code, warehouses)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="block">
                <span className="font-medium text-[var(--adm-text)]">
                  Mã vận đơn tự nhập (tùy chọn)
                </span>
                <input
                  type="text"
                  value={shipTrackingOverride}
                  onChange={(e) => setShipTrackingOverride(e.target.value)}
                  placeholder="Để trống để hệ thống tự cấp mã vận đơn (VD: VTP-2026-...)"
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs"
                />
              </label>

              <label className="block">
                <span className="font-medium text-[var(--adm-text)]">
                  Ghi chú đóng gói &amp; giao vận
                </span>
                <input
                  type="text"
                  value={shipNote}
                  onChange={(e) => setShipNote(e.target.value)}
                  placeholder="VD: Đóng gói chống ẩm cho trang phục..."
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
                />
              </label>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShippingTarget(null)}
                className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-[var(--adm-text-muted)]"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={busyKey === `ship-${shippingTarget.order.orderCode}`}
                className="rounded-full bg-[var(--adm-text)] px-6 py-2 font-medium uppercase tracking-[0.14em] text-[var(--adm-surface)] disabled:opacity-50"
              >
                {busyKey === `ship-${shippingTarget.order.orderCode}`
                  ? 'Đang bàn giao...'
                  : 'Xác nhận Giao vận'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* QR PREVIEW MODAL */}
      {qrPreview ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Mã QR vận đơn"
          data-testid="real-qr-svg-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-6 text-center shadow-2xl">
            <p className="ledger-eyebrow text-[var(--adm-text-muted)]">
              Mã QR vận đơn ·{' '}
              {SHIPPING_METHOD_LABELS[
                qrPreview.shipment.carrier as ShippingMethod
              ] || qrPreview.shipment.carrier}
            </p>
            <h3 className="font-editorial mt-1 text-2xl text-[var(--adm-text)]">
              Vận đơn {qrPreview.shipment.trackingCode}
            </h3>
            <p className="mt-0.5 text-[11px] text-[var(--adm-text-muted)]">
              Đơn <span className="font-mono">{qrPreview.orderCode}</span> ·{' '}
              {formatWarehouseLabel(qrPreview.shipment.warehouseCode, warehouses)}
            </p>
            <div className="mx-auto mt-4 inline-flex rounded-2xl border border-[var(--adm-border)] bg-white p-4 shadow-sm">
              <img
                src={qrPreview.svgDataUrl}
                alt={`Mã QR cho vận đơn ${qrPreview.shipment.trackingCode}`}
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
                className="rounded-full bg-[var(--adm-text)] px-5 py-2 text-xs font-medium text-[var(--adm-surface)]"
              >
                ↓ Tải nhãn vận đơn PDF
              </button>
              <button
                type="button"
                onClick={() => setQrPreview(null)}
                className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-xs text-[var(--adm-text-muted)]"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <PickingListPrintModal
        pickingList={pickingList}
        warehouses={warehouses}
        skuLookupMap={skuLookupMap}
        onClose={() => setPickingList(null)}
      />
    </section>
  );
}
