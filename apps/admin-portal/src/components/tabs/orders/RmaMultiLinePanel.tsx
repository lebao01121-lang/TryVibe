'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ExchangePolicy,
  OrderStatus,
  RmaExchangeMode,
  RmaReasonCode,
  RmaStatus,
  RmaType,
  ShippingMethod,
  resolveYaMeItemPolicy,
  type CatalogSkuDirectoryItemDto,
  type OrderDTO,
  type RmaRequestDTO,
  type StockLevelAdminDto,
  type WarehouseDto,
} from '@atelier/contracts';
import { dispatchAdminNavigate } from '@/lib/admin-cross-tab-intent';
import { adminFetch, extractList } from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { AdminModalShell } from '../../AdminModalShell';
import { PaginationBar } from '../../PaginationBar';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  fetchAdminCatalogSkuDirectory,
  type HumanSkuDisplayMeta,
} from '../procurement/procurement-utils';
import { OrderGarmentThumb } from './OrderGarmentThumb';
import {
  FORMAT_VND,
  RMA_REASON_LABELS,
  RMA_STATUS_STYLE,
  RMA_TYPE_LABELS,
  SHIPPING_METHOD_LABELS,
  cleanOrderColorName,
  formatExchangePolicyVi,
  formatWarehouseLabel,
  formatWarrantyPolicyVi,
  resolveRmaFourStepProgress,
} from './order-utils';

export interface RmaMultiLinePanelProps {
  rmas: readonly RmaRequestDTO[];
  orders?: readonly OrderDTO[];
  warehouses: readonly WarehouseDto[];
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta> | null;
  compactHeader?: boolean;
  externalOpenCreateToken?: number | null;
  initialCreateOrderCode?: string | null;
  onConsumedCreateOrderCode?: () => void;
  onRefresh: () => Promise<void>;
  onJumpToOrderCode: (orderCode: string) => void;
}

// Inspection passed, but the stock or refund step failed: pressing again finishes the return.
const isUnfinishedQcStatus = (status: RmaStatus): boolean =>
  status === RmaStatus.QC_PASSED || status === RmaStatus.REFUND_PROCESSING;

export function RmaMultiLinePanel({
  rmas,
  orders = [],
  warehouses,
  skuLookupMap,
  compactHeader = false,
  externalOpenCreateToken,
  initialCreateOrderCode,
  onConsumedCreateOrderCode,
  onRefresh,
  onJumpToOrderCode,
}: RmaMultiLinePanelProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<
    'ALL' | 'PENDING' | 'PROCESSING' | 'DONE' | 'REJECTED'
  >('ALL');
  const [typeFilter, setTypeFilter] = useState<'ALL' | RmaType>('ALL');
  const [detailRmaId, setDetailRmaId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Return shipment tracking input per ticket
  const [returnCarrierDraft, setReturnCarrierDraft] = useState('GHN');
  const [returnTrackingDraft, setReturnTrackingDraft] = useState('');

  // Create RMA / 365-Day Warranty Repair modal
  const [createOpen, setCreateOpen] = useState(false);
  const [createOrderQuery, setCreateOrderQuery] = useState('');
  const [serverSearchedOrders, setServerSearchedOrders] = useState<OrderDTO[]>(
    [],
  );
  const [searchingServerOrders, setSearchingServerOrders] = useState(false);
  const [createOrderId, setCreateOrderId] = useState('');
  const [createItemId, setCreateItemId] = useState('');
  const [createQty, setCreateQty] = useState(1);
  const [createType, setCreateType] = useState<RmaType>(
    RmaType.WARRANTY_REPAIR,
  );
  const [createReason, setCreateReason] = useState<RmaReasonCode>(
    RmaReasonCode.LOI_SAN_XUAT,
  );
  const [createReturnCarrier, setCreateReturnCarrier] = useState('GHN');
  const [createReturnTracking, setCreateReturnTracking] = useState('');
  const [createNote, setCreateNote] = useState('');

  // Lightbox for evidence photos
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  // Reject RMA modal
  const [rejectingRma, setRejectingRma] = useState<RmaRequestDTO | null>(null);
  const [rejectRmaReason, setRejectRmaReason] = useState('');

  // 3-Criterion QC Modal with dynamic receiving warehouse selector
  const [qcRma, setQcRma] = useState<RmaRequestDTO | null>(null);
  const [tagsIntact, setTagsIntact] = useState(true);
  const [unwashed, setUnwashed] = useState(true);
  const [noStainsOrOdor, setNoStainsOrOdor] = useState(true);
  const [qcPassedOverride, setQcPassedOverride] = useState<boolean | null>(
    null,
  );
  const [qcWarehouseCode, setQcWarehouseCode] = useState('');
  const [inspectorNote, setInspectorNote] = useState('');

  // Replacement Order Modal
  const [replacingRma, setReplacingRma] = useState<RmaRequestDTO | null>(null);
  const [replaceWarehouseCode, setReplaceWarehouseCode] = useState('');
  const [replaceCarrier, setReplaceCarrier] = useState<ShippingMethod>(
    ShippingMethod.GHN,
  );
  const [replaceTargetSkuId, setReplaceTargetSkuId] = useState('');
  const [replaceSkuSearch, setReplaceSkuSearch] = useState('');
  const [replaceNote, setReplaceNote] = useState('');
  const [catalogSkus, setCatalogSkus] = useState<CatalogSkuDirectoryItemDto[]>(
    [],
  );
  const [stockLevels, setStockLevels] = useState<StockLevelAdminDto[]>([]);

  const defaultWh = warehouses[0]?.code || 'CENTRAL_WH';
  const lastExternalOpenTokenRef = useRef<number | null>(null);

  const orderByCode = useMemo(() => {
    const map = new Map<string, OrderDTO>();
    for (const ord of orders) {
      map.set(ord.orderCode, ord);
      map.set(ord.id, ord);
    }
    return map;
  }, [orders]);

  const resolveRmaCustomer = useMemo(
    () => (rma: RmaRequestDTO) => {
      const linked =
        (rma.orderCode ? orderByCode.get(rma.orderCode) : undefined) ??
        (rma.orderId ? orderByCode.get(rma.orderId) : undefined);
      const raw = rma as unknown as Record<string, unknown>;
      const name =
        linked?.shippingAddress?.recipientName ||
        (typeof raw.customerName === 'string' ? raw.customerName : '') ||
        '';
      const phone =
        linked?.shippingAddress?.phone ||
        (typeof raw.customerPhone === 'string' ? raw.customerPhone : '') ||
        '';
      return { name, phone };
    },
    [orderByCode],
  );

  const filteredRmas = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rmas.filter((rma) => {
      if (typeFilter !== 'ALL' && rma.type !== typeFilter) {
        return false;
      }
      if (statusFilter === 'PENDING' && rma.status !== RmaStatus.RMA_REQUESTED) {
        return false;
      }
      if (
        statusFilter === 'PROCESSING' &&
        !(
          rma.status === RmaStatus.RMA_APPROVED ||
          rma.status === RmaStatus.EXCHANGE_RESERVED ||
          rma.status === RmaStatus.INSTANT_2WAY_DISPATCHED ||
          rma.status === RmaStatus.RETURN_IN_TRANSIT ||
          rma.status === RmaStatus.QC_INSPECTING ||
          rma.status === RmaStatus.REFUND_PROCESSING
        )
      ) {
        return false;
      }
      if (
        statusFilter === 'DONE' &&
        !(
          rma.status === RmaStatus.QC_PASSED ||
          rma.status === RmaStatus.EXCHANGE_SHIPPED ||
          rma.status === RmaStatus.RMA_COMPLETED
        )
      ) {
        return false;
      }
      if (
        statusFilter === 'REJECTED' &&
        !(
          rma.status === RmaStatus.RMA_REJECTED ||
          rma.status === RmaStatus.QC_FAILED
        )
      ) {
        return false;
      }
      if (q) {
        const cust = resolveRmaCustomer(rma);
        const hay = [
          rma.rmaCode,
          rma.orderCode ?? '',
          rma.replacementOrderCode ?? '',
          rma.returnTrackingNumber ?? '',
          rma.customerNote ?? '',
          cust.name,
          cust.phone,
          RMA_TYPE_LABELS[rma.type] ?? '',
          RMA_REASON_LABELS[rma.reasonCode] ?? '',
          ...(rma.items?.map((i) => `${i.productName ?? ''} ${i.skuCode ?? ''}`) ??
            []),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [rmas, search, statusFilter, typeFilter, resolveRmaCustomer]);

  const rmasPag = usePagination(filteredRmas, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [search, statusFilter, typeFilter],
  });

  const detailRma = useMemo(
    () => (detailRmaId ? rmas.find((r) => r.id === detailRmaId) ?? null : null),
    [rmas, detailRmaId],
  );

  const eligibleOrders = useMemo(() => {
    const merged = new Map<string, OrderDTO>();
    for (const o of orders) {
      if (
        o.status === OrderStatus.DELIVERED ||
        o.status === OrderStatus.COMPLETED ||
        o.status === OrderStatus.SHIPPED
      ) {
        merged.set(o.id, o);
      }
    }
    for (const o of serverSearchedOrders) {
      if (
        o.status === OrderStatus.DELIVERED ||
        o.status === OrderStatus.COMPLETED ||
        o.status === OrderStatus.SHIPPED
      ) {
        merged.set(o.id, o);
      }
    }
    const list = Array.from(merged.values());
    const q = createOrderQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter((ord) => {
      const hay = `${ord.orderCode} ${ord.shippingAddress?.recipientName ?? ''} ${ord.shippingAddress?.phone ?? ''} ${ord.customerEmail ?? ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [orders, serverSearchedOrders, createOrderQuery]);

  const selectedCreateOrder = useMemo(
    () =>
      eligibleOrders.find((o) => o.id === createOrderId) ??
      serverSearchedOrders.find((o) => o.id === createOrderId) ??
      orders.find((o) => o.id === createOrderId) ??
      eligibleOrders[0] ??
      null,
    [eligibleOrders, serverSearchedOrders, orders, createOrderId],
  );

  // Async server order lookup for Create RMA / 365-day Warranty modal (supports orders older than initial 1000 rows)
  useEffect(() => {
    if (!createOpen) return undefined;
    const q = createOrderQuery.trim();
    if (q.length < 2) return undefined;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setSearchingServerOrders(true);
      void adminFetch<unknown>(
        `/api/v1/admin/orders?limit=50&q=${encodeURIComponent(q)}`,
      ).then((res) => {
        if (cancelled) return;
        setSearchingServerOrders(false);
        if (res.ok && res.data) {
          const found = extractList<OrderDTO>(res.data, [
            'items',
            'orders',
            'list',
          ]);
          setServerSearchedOrders(found);
          const firstEligible = found.find(
            (o) =>
              o.status === OrderStatus.DELIVERED ||
              o.status === OrderStatus.COMPLETED ||
              o.status === OrderStatus.SHIPPED,
          );
          if (firstEligible) {
            setCreateOrderId((prev) => prev || firstEligible.id);
            setCreateItemId((prev) => prev || firstEligible.items[0]?.id || '');
          }
        }
      });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [createOpen, createOrderQuery]);

  useEffect(() => {
    if (
      !externalOpenCreateToken ||
      lastExternalOpenTokenRef.current === externalOpenCreateToken
    ) {
      return;
    }
    lastExternalOpenTokenRef.current = externalOpenCreateToken;
    const firstOrd = eligibleOrders[0] ?? orders[0];
    setCreateOrderQuery('');
    setCreateOrderId(firstOrd?.id ?? '');
    setCreateItemId(firstOrd?.items[0]?.id ?? '');
    setCreateOpen(true);
  }, [externalOpenCreateToken, eligibleOrders, orders]);

  // Auto-open Create RMA modal when navigated with openCreateRma intent
  useEffect(() => {
    if (initialCreateOrderCode === null || initialCreateOrderCode === undefined) {
      return;
    }
    const code = initialCreateOrderCode.trim();
    setCreateOpen(true);
    if (code) {
      setCreateOrderQuery(code);
      const localMatch = orders.find(
        (o) => o.orderCode.toLowerCase() === code.toLowerCase(),
      );
      if (localMatch) {
        setCreateOrderId(localMatch.id);
        setCreateItemId(localMatch.items[0]?.id ?? '');
      }
    } else if (orders.length > 0) {
      const first =
        orders.find(
          (o) =>
            o.status === OrderStatus.DELIVERED ||
            o.status === OrderStatus.COMPLETED ||
            o.status === OrderStatus.SHIPPED,
        ) ?? orders[0]!;
      setCreateOrderId(first.id);
      setCreateItemId(first.items[0]?.id ?? '');
    }
    onConsumedCreateOrderCode?.();
  }, [initialCreateOrderCode, orders, onConsumedCreateOrderCode]);

  // Lazy-load catalog SKUs + stock levels when ORD-EX replacement modal opens
  useEffect(() => {
    if (!replacingRma) return;
    if (catalogSkus.length === 0) {
      void fetchAdminCatalogSkuDirectory().then((items) => {
        if (items.length > 0) setCatalogSkus(items);
      });
    }
    if (stockLevels.length === 0) {
      void adminFetch<unknown>(
        '/api/v1/admin/inventory/stock-levels?limit=2000',
      ).then((res) => {
        if (res.ok && res.data) {
          setStockLevels(
            extractList<StockLevelAdminDto>(res.data, [
              'items',
              'stockLevels',
              'list',
            ]),
          );
        }
      });
    }
  }, [replacingRma, catalogSkus.length, stockLevels.length]);

  const stockLookup = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of stockLevels) {
      map.set(`${s.skuId}::${s.warehouseCode}`, s.availableQty);
    }
    return map;
  }, [stockLevels]);

  const replacementVariantOptions = useMemo(() => {
    if (!replacingRma) return [];
    const sourceSkuId = replacingRma.items?.[0]?.skuId ?? '';
    const sourceProductName = (
      replacingRma.items?.[0]?.productName ?? ''
    ).toLowerCase();
    const sourceCatalogEntry = catalogSkus.find((c) => c.skuId === sourceSkuId);
    const sourceProductId = sourceCatalogEntry?.productId ?? '';
    const q = replaceSkuSearch.trim().toLowerCase();

    return catalogSkus
      .map((sku) => {
        const isSameProduct =
          (sourceProductId && sku.productId === sourceProductId) ||
          (sourceProductName &&
            (sku.productName ?? '').toLowerCase() === sourceProductName);
        const whAvl =
          stockLookup.get(`${sku.skuId}::${replaceWarehouseCode}`) ?? 0;
        return { ...sku, isSameProduct, whAvl };
      })
      .filter((sku) => {
        if (!q) return true;
        const hay = `${sku.productName ?? ''} ${sku.skuCode} ${sku.colorName ?? ''} ${sku.sizeCode ?? ''}`.toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => {
        if (a.isSameProduct !== b.isSameProduct) {
          return a.isSameProduct ? -1 : 1;
        }
        if ((a.whAvl > 0) !== (b.whAvl > 0)) {
          return a.whAvl > 0 ? -1 : 1;
        }
        return (a.productName || a.skuCode).localeCompare(
          b.productName || b.skuCode,
          'vi',
        );
      });
  }, [replacingRma, catalogSkus, stockLookup, replaceWarehouseCode, replaceSkuSearch]);

  const handleJumpToRefund = (rma: RmaRequestDTO) => {
    dispatchAdminNavigate({
      tab: 'payments',
      orderCode: rma.orderCode ?? undefined,
      rmaId: rma.id,
      rmaCode: rma.rmaCode,
      refundAmountVnd: rma.refundAmountVnd ?? undefined,
      searchQuery: rma.orderCode ?? rma.rmaCode,
    });
    emitPortalToast({
      kind: 'info',
      title: 'CHUYỂN SỔ QUỸ HOÀN TIỀN',
      message: `Đang mở Sổ Quỹ & Thuế cho phiếu ${rma.rmaCode}${rma.refundAmountVnd != null ? ` (${FORMAT_VND(rma.refundAmountVnd)})` : ''}.`,
    });
  };

  const handleJumpToRtv = (rma: RmaRequestDTO) => {
    const firstItem = rma.items?.[0];
    const resolvedSkuCode =
      firstItem?.skuCode ||
      catalogSkus.find((s) => s.skuId === firstItem?.skuId)?.skuCode;
    dispatchAdminNavigate({
      tab: 'procurement',
      action: 'CREATE_RTV',
      skuId: firstItem?.skuId,
      skuCode: resolvedSkuCode,
      qty: firstItem?.qty || rma.qty || 1,
      rmaCode: rma.rmaCode,
      orderCode: rma.orderCode ?? undefined,
    });
    emitPortalToast({
      kind: 'info',
      title: 'CHUYỂN LẬP PHIẾU TRẢ HÀNG LỖI VỀ XƯỞNG',
      message: `Đang mở Nhập Hàng & Đặt Xưởng để lập phiếu trả hàng lỗi về xưởng cho ${rma.rmaCode}.`,
    });
  };

  const handleCreateRmaTicket = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const targetOrder = selectedCreateOrder;
    const item =
      targetOrder?.items.find((it) => it.id === createItemId) ??
      targetOrder?.items[0] ??
      null;
    if (!targetOrder || !item) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng chọn đơn hàng đã giao và sản phẩm cần tạo phiếu.',
      });
      return;
    }
    setBusyAction('create-rma');
    setFeedback(null);
    const res = await adminFetch<RmaRequestDTO>('/api/v1/admin/rma', {
      method: 'POST',
      body: JSON.stringify({
        orderId: targetOrder.id,
        orderItemId: item.id,
        type: createType,
        reasonCode: createReason,
        qty: Math.max(1, Math.min(item.qty, Number(createQty) || 1)),
        items: [
          {
            orderItemId: item.id,
            skuId: item.skuId,
            qty: Math.max(1, Math.min(item.qty, Number(createQty) || 1)),
            reason: RMA_REASON_LABELS[createReason],
          },
        ],
        returnTrackingNumber: createReturnTracking.trim() || undefined,
        returnCarrierCode: createReturnTracking.trim()
          ? createReturnCarrier
          : undefined,
        customerNote: createNote.trim() || undefined,
      }),
    });
    setBusyAction(null);
    if (res.ok) {
      const msg = `Đã tạo phiếu ${RMA_TYPE_LABELS[createType]} (${res.data?.rmaCode ?? targetOrder.orderCode}).`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'TẠO PHIẾU RMA / BẢO HÀNH', message: msg });
      setCreateOpen(false);
      setCreateReturnTracking('');
      setCreateNote('');
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || 'Không thể tạo phiếu đổi trả / bảo hành.',
      });
    }
  };

  const handleApproveRma = async (rma: RmaRequestDTO, withTrackingDraft = false) => {
    setBusyAction(`approve-${rma.id}`);
    setFeedback(null);
    const tracking = withTrackingDraft ? returnTrackingDraft.trim() : '';
    const res = await adminFetch<unknown>(
      `/api/v1/admin/rma/${encodeURIComponent(rma.id)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...(tracking
            ? {
                returnTrackingNumber: tracking,
                returnCarrierCode: returnCarrierDraft || 'GHN',
              }
            : {}),
        }),
      },
    );
    if (res.ok) {
      const msg = `Đã duyệt phiếu đổi trả ${rma.rmaCode} (${rma.exchangeMode === RmaExchangeMode.INSTANT_2WAY ? 'Đổi 2 chiều tức thì' : 'Kiểm tra tại kho'}).`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'DUYỆT ĐỔI TRẢ', message: msg });
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || `Không thể duyệt phiếu đổi trả ${rma.rmaCode}.`,
      });
    }
    setBusyAction(null);
  };

  const handleConfirmRejectRma = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!rejectingRma) return;
    if (rejectRmaReason.trim().length < 2) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng nhập lý do từ chối RMA để thông báo khách hàng.',
      });
      return;
    }

    setBusyAction(`reject-rma-${rejectingRma.id}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/rma/${encodeURIComponent(rejectingRma.id)}/reject`,
      {
        method: 'POST',
        body: JSON.stringify({ reason: rejectRmaReason.trim() }),
      },
    );

    if (res.ok) {
      const msg = `Đã từ chối phiếu đổi trả ${rejectingRma.rmaCode} và gửi thông báo lý do tới khách hàng.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'info', title: 'TỪ CHỐI ĐỔI TRẢ', message: msg });
      setRejectingRma(null);
      setRejectRmaReason('');
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể từ chối phiếu đổi trả ${rejectingRma.rmaCode}.`,
      });
    }
    setBusyAction(null);
  };

  const openQcDialog = (rma: RmaRequestDTO) => {
    setQcRma(rma);
    setTagsIntact(true);
    setUnwashed(true);
    setNoStainsOrOdor(true);
    setQcPassedOverride(null);
    setQcWarehouseCode(defaultWh);
    setReturnCarrierDraft(rma.returnCarrierCode || 'GHN');
    setReturnTrackingDraft(rma.returnTrackingNumber || '');
    setInspectorNote('');
  };

  const computedQcPassed =
    qcPassedOverride !== null
      ? qcPassedOverride
      : tagsIntact && unwashed && noStainsOrOdor;

  const handleSubmitQc = async () => {
    if (!qcRma) return;
    setBusyAction(`qc-${qcRma.id}`);
    setFeedback(null);

    const selectedWh = warehouses.find((w) => w.code === qcWarehouseCode);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/rma/${encodeURIComponent(qcRma.id)}/qc-complete`,
      {
        method: 'POST',
        body: JSON.stringify({
          tagsIntact,
          unwashed,
          noStainsOrOdor,
          passed: computedQcPassed,
          warehouseCode: qcWarehouseCode || undefined,
          warehouseId: selectedWh?.id,
          returnTrackingNumber: returnTrackingDraft.trim() || undefined,
          returnCarrierCode: returnTrackingDraft.trim()
            ? returnCarrierDraft || 'GHN'
            : undefined,
          inspectorNote: inspectorNote.trim() || undefined,
        }),
      },
    );

    if (res.ok) {
      const whFriendly = formatWarehouseLabel(
        qcWarehouseCode || defaultWh,
        warehouses,
      );
      const msg = computedQcPassed
        ? `Đạt kiểm định cho ${qcRma.rmaCode} tại ${whFriendly} — đã hoàn tồn kho / kích hoạt hoàn tiền hoặc chốt đơn đổi.`
        : `Không đạt kiểm định cho ${qcRma.rmaCode} — đã ghi nhận kết quả kiểm tra.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'KIỂM ĐỊNH HÀNG HOÀN',
        message: msg,
      });
      setQcRma(null);
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể hoàn tất kiểm định hàng hoàn cho ${qcRma.rmaCode}.`,
      });
    }
    setBusyAction(null);
  };

  const openReplacementDialog = (rma: RmaRequestDTO) => {
    setReplacingRma(rma);
    setReplaceWarehouseCode(defaultWh);
    setReplaceCarrier(ShippingMethod.GHN);
    setReplaceTargetSkuId(rma.targetSkuId || rma.items?.[0]?.skuId || '');
    setReplaceSkuSearch('');
    setReplaceNote(`Đơn gửi hàng đổi cho phiếu ${rma.rmaCode}`);
  };

  const handleCreateReplacement = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (!replacingRma) return;

    setBusyAction(`replace-${replacingRma.id}`);
    setFeedback(null);

    const res = await adminFetch<{
      orderCode?: string;
      replacementOrderCode?: string;
    }>(
      `/api/v1/admin/rma/${encodeURIComponent(replacingRma.id)}/create-replacement-order`,
      {
        method: 'POST',
        body: JSON.stringify({
          targetSkuId: replaceTargetSkuId.trim() || undefined,
          warehouseCode: replaceWarehouseCode || undefined,
          carrier: replaceCarrier,
          note: replaceNote.trim() || undefined,
        }),
      },
    );

    if (res.ok) {
      const code =
        res.data?.orderCode || res.data?.replacementOrderCode || 'đơn đổi mới';
      const msg = `Đã khởi tạo đơn đổi thay thế ${code} liên kết với ${replacingRma.rmaCode}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'ĐƠN ĐỔI THAY THẾ',
        message: msg,
      });
      setReplacingRma(null);
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể tạo đơn đổi thay thế cho ${replacingRma.rmaCode}.`,
      });
    }
    setBusyAction(null);
  };

  return (
    <section
      data-testid="rma-multiline-panel"
      className="overflow-hidden rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)]"
    >
      <div className="border-b border-[var(--adm-border)] px-5 py-4">
        {!compactHeader ? (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold text-[var(--adm-text)]">
                Yêu cầu Đổi trả &amp; Bảo hành ({filteredRmas.length})
              </h3>
              <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
                Đổi cỡ, đổi màu, hoàn tiền 14 ngày và bảo hành sửa chữa 365 ngày
              </p>
            </div>

            <button
              type="button"
              data-testid="btn-open-create-rma"
              onClick={() => {
                const firstOrd = eligibleOrders[0] ?? orders[0];
                setCreateOrderQuery('');
                setCreateOrderId(firstOrd?.id ?? '');
                setCreateItemId(firstOrd?.items[0]?.id ?? '');
                setCreateOpen(true);
              }}
              className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90"
            >
              + Tạo phiếu đổi trả / bảo hành
            </button>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Tìm mã phiếu, tên/SĐT khách, đơn gốc..."
              className="w-64 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-1.5 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
            />
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ['ALL', 'Tất cả'],
                  ['PENDING', '① Chờ duyệt'],
                  ['PROCESSING', '②–③ Đang xử lý'],
                  ['DONE', '④ Hoàn tất'],
                  ['REJECTED', 'Từ chối / Không đạt'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setStatusFilter(key)}
                  className={`rounded-full px-3 py-1 text-[11px] transition-colors ${
                    statusFilter === key
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:border-[var(--adm-text)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {(
              [
                ['ALL', 'Mọi loại phiếu'],
                [RmaType.SIZE_EXCHANGE, 'Đổi cỡ'],
                [RmaType.COLOR_EXCHANGE, 'Đổi màu'],
                [RmaType.RETURN_REFUND, 'Hoàn tiền'],
                [RmaType.WARRANTY_REPAIR, 'Bảo hành 365 ngày'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                data-testid={`rma-type-filter-${key.toLowerCase()}`}
                onClick={() => setTypeFilter(key)}
                className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                  typeFilter === key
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
            className={`mt-3 rounded-2xl border px-4 py-3 text-xs ${
              feedback.kind === 'success'
                ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                : 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300'
            }`}
          >
            {feedback.message}
          </div>
        ) : null}
      </div>

      {/* Compact Returns/Exchange Table */}
      <div className="overflow-x-auto w-full">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
            <tr>
              <th className="whitespace-nowrap px-4 py-2.5">Mã phiếu &amp; Đơn gốc</th>
              <th className="px-3 py-2.5">Sản phẩm, Nhu cầu &amp; Lý do</th>
              <th className="whitespace-nowrap px-3 py-2.5">Hình thức</th>
              <th className="whitespace-nowrap px-3 py-2.5 text-right">
                Hoàn tiền / Lệch giá
              </th>
              <th className="whitespace-nowrap px-3 py-2.5">Trạng thái</th>
              <th className="whitespace-nowrap px-4 py-2.5 text-right">Thao tác</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--adm-border)]">
            {filteredRmas.length === 0 ? (
              <tr>
                <td
                  colSpan={6}
                  className="px-6 py-10 text-center text-xs text-[var(--adm-text-muted)]"
                >
                  Chưa có yêu cầu đổi / trả hàng nào khớp bộ lọc.
                </td>
              </tr>
            ) : (
              rmasPag.paginatedItems.map((rma) => {
                const isInstant =
                  rma.exchangeMode === RmaExchangeMode.INSTANT_2WAY;
                const statusMeta = RMA_STATUS_STYLE[rma.status] ?? {
                  label: 'Đang xử lý',
                  cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
                };
                const canApprove = rma.status === RmaStatus.RMA_REQUESTED;
                const isUnfinishedQc = isUnfinishedQcStatus(rma.status);
                const canRunQc =
                  isUnfinishedQc ||
                  rma.status === RmaStatus.EXCHANGE_RESERVED ||
                  rma.status === RmaStatus.INSTANT_2WAY_DISPATCHED ||
                  rma.status === RmaStatus.RETURN_IN_TRANSIT ||
                  rma.status === RmaStatus.QC_INSPECTING ||
                  rma.status === RmaStatus.RMA_APPROVED;
                const isExchange =
                  rma.type === RmaType.SIZE_EXCHANGE ||
                  rma.type === RmaType.COLOR_EXCHANGE;
                const canCreateReplacement =
                  isExchange &&
                  !rma.replacementOrderId &&
                  !rma.replacementOrderCode &&
                  rma.status !== RmaStatus.RMA_REJECTED &&
                  rma.status !== RmaStatus.QC_FAILED;

                const firstRmaItem = rma.items?.[0];
                const linkedOrder =
                  (rma.orderCode ? orderByCode.get(rma.orderCode) : undefined) ??
                  (rma.orderId ? orderByCode.get(rma.orderId) : undefined);
                const fallbackOrdItem = linkedOrder?.items[0];
                const thumbSkuId =
                  firstRmaItem?.skuId ?? fallbackOrdItem?.skuId ?? null;
                const thumbSkuCode =
                  firstRmaItem?.skuCode ?? fallbackOrdItem?.skuCode ?? null;
                const displayProdName =
                  firstRmaItem?.productName ??
                  fallbackOrdItem?.productName ??
                  thumbSkuCode ??
                  'Sản phẩm trong đơn';

                const photoCount = Array.from(
                  new Set([
                    ...(rma.evidencePhotoUrls ?? []),
                    ...(rma.items?.flatMap((it) => it.evidencePhotoUrls ?? []) ??
                      []),
                  ]),
                ).length;

                return (
                  <tr
                    key={rma.id}
                    onClick={() => {
                      setDetailRmaId(rma.id);
                      setReturnCarrierDraft(rma.returnCarrierCode || 'GHN');
                      setReturnTrackingDraft(rma.returnTrackingNumber || '');
                    }}
                    className={`cursor-pointer transition-colors hover:bg-[var(--adm-surface-subtle)] ${
                      detailRmaId === rma.id ? 'bg-[var(--adm-surface-subtle)]' : ''
                    }`}
                  >
                    <td className="whitespace-nowrap px-4 py-3 align-top">
                      <p className="font-mono text-xs font-bold text-[var(--adm-text)]">
                        {rma.rmaCode}
                      </p>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px]">
                        {rma.orderCode ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onJumpToOrderCode(rma.orderCode!);
                            }}
                            className="font-mono text-[var(--adm-text)] underline"
                          >
                            Đơn: {rma.orderCode}
                          </button>
                        ) : null}
                        {rma.replacementOrderCode ? (
                          <button
                            type="button"
                            data-testid={`badge-replacement-order-${rma.id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onJumpToOrderCode(rma.replacementOrderCode!);
                            }}
                            className="rounded bg-emerald-500/12 px-1.5 py-0 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300"
                          >
                            → {rma.replacementOrderCode}
                          </button>
                        ) : null}
                      </div>
                      {(() => {
                        const cust = resolveRmaCustomer(rma);
                        return cust.name || cust.phone ? (
                          <p
                            title={`${cust.name}${cust.phone ? ` · ${cust.phone}` : ''}`}
                            className="mt-0.5 max-w-[170px] truncate text-[10.5px] text-[var(--adm-text-muted)]"
                          >
                            {cust.name || 'Khách hàng'}
                            {cust.phone ? ` · ${cust.phone}` : ''}
                          </p>
                        ) : null;
                      })()}
                    </td>

                    <td className="px-3 py-3 align-top">
                      <div className="flex items-start gap-2.5">
                        <OrderGarmentThumb
                          skuId={thumbSkuId}
                          skuCode={thumbSkuCode}
                          alt={displayProdName}
                          skuLookupMap={skuLookupMap}
                        />
                        <div className="min-w-0">
                          <p
                            title={displayProdName}
                            className="max-w-[230px] truncate font-semibold text-[var(--adm-text)]"
                          >
                            {displayProdName}
                          </p>
                          <p className="mt-0.5 text-[11px] text-[var(--adm-text)]">
                            {RMA_TYPE_LABELS[rma.type]} ·{' '}
                            <span className="text-[var(--adm-text-muted)]">
                              {RMA_REASON_LABELS[rma.reasonCode]} · SL: {rma.qty}
                              {photoCount > 0 ? ` · ${photoCount} ảnh` : ''}
                            </span>
                          </p>
                          {(() => {
                            const probeName =
                              rma.items
                                ?.map(
                                  (i) =>
                                    `${i.productName ?? ''} ${i.skuCode ?? ''}`,
                                )
                                .join(' ') || displayProdName;
                            const pol = resolveYaMeItemPolicy(probeName, 5);
                            return (
                              <div className="mt-1 flex flex-wrap items-center gap-1 text-[9.5px]">
                                <span
                                  className={`whitespace-nowrap rounded-full border px-2 py-0.5 font-medium ${
                                    pol.exchangePolicy ===
                                    ExchangePolicy.NON_EXCHANGEABLE_HYGIENE
                                      ? 'border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                      : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                                  }`}
                                >
                                  {formatExchangePolicyVi(pol.exchangePolicy)}
                                </span>
                                <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 text-[var(--adm-text-muted)]">
                                  {formatWarrantyPolicyVi(pol.warrantyPolicy)}
                                </span>
                              </div>
                            );
                          })()}
                        </div>
                      </div>
                    </td>

                    <td className="whitespace-nowrap px-3 py-3 align-top">
                      <span
                        className={`inline-flex rounded-full border px-2.5 py-0.5 text-[10px] font-medium ${
                          isInstant
                            ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                            : 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                        }`}
                      >
                        {isInstant ? 'Đổi 2 chiều tức thì' : 'Kiểm tra tại kho'}
                      </span>
                    </td>

                    <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono tabular-nums">
                      {rma.type === RmaType.WARRANTY_REPAIR ? (
                        <span className="rounded-full border border-blue-500/35 bg-blue-500/15 px-2.5 py-0.5 font-sans text-[10px] font-semibold text-blue-700 dark:text-blue-300">
                          Bảo hành 0₫ (365 ngày)
                        </span>
                      ) : rma.refundAmountVnd != null ? (
                        <p className="font-semibold text-[var(--adm-text)]">
                          {FORMAT_VND(rma.refundAmountVnd)}
                        </p>
                      ) : typeof rma.priceDifferenceVnd === 'number' &&
                        rma.priceDifferenceVnd !== 0 ? (
                        <p className="font-semibold text-[var(--adm-text)]">
                          {FORMAT_VND(rma.priceDifferenceVnd)}
                        </p>
                      ) : (
                        <span className="text-[var(--adm-text-muted)]">Đổi ngang giá</span>
                      )}
                    </td>

                    <td className="whitespace-nowrap px-4 py-3.5 align-top">
                      {(() => {
                        const prog = resolveRmaFourStepProgress(rma);
                        return (
                          <div className="space-y-1.5">
                            <span
                              className={`inline-flex rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium ${statusMeta.cls}`}
                            >
                              {statusMeta.label}
                            </span>
                            <div
                              data-testid={`rma-4step-stepper-${rma.id}`}
                              title={prog.steps.join(' → ')}
                              className="flex items-center gap-1"
                            >
                              {[1, 2, 3, 4].map((stepIdx) => {
                                const done = stepIdx <= prog.currentStep;
                                return (
                                  <span
                                    key={stepIdx}
                                    className={`h-1.5 w-6 rounded-full ${
                                      prog.rejected && stepIdx === prog.currentStep
                                        ? 'bg-[#C81E1E]'
                                        : done
                                          ? 'bg-[#15803D]'
                                          : 'bg-[var(--adm-border-strong)]'
                                    }`}
                                  />
                                );
                              })}
                              <span className="ml-1 font-mono text-[9.5px] tabular-nums text-[var(--adm-text-muted)]">
                                B{prog.currentStep}/4
                              </span>
                            </div>
                            {rma.returnTrackingNumber ? (
                              <p className="font-mono text-[10px] text-[var(--adm-text-muted)]">
                                Vận đơn hoàn: {rma.returnCarrierCode ? `${rma.returnCarrierCode}: ` : ''}
                                {rma.returnTrackingNumber}
                              </p>
                            ) : null}
                          </div>
                        );
                      })()}
                    </td>

                    <td
                      className="whitespace-nowrap px-5 py-3.5 text-right align-top"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="whitespace-nowrap shrink-0 flex items-center justify-end gap-1.5">
                        {rma.type === RmaType.RETURN_REFUND && isUnfinishedQc ? (
                          <button
                            type="button"
                            data-testid={`btn-rma-jump-refund-${rma.id}`}
                            onClick={() => handleJumpToRefund(rma)}
                            className="whitespace-nowrap rounded-full bg-[#1D4ED8] px-3 py-1 text-[10.5px] font-semibold text-white hover:opacity-90"
                          >
                            Chuyển Hoàn tiền
                          </button>
                        ) : null}
                        {rma.reasonCode === RmaReasonCode.LOI_SAN_XUAT ? (
                          <button
                            type="button"
                            data-testid={`rma-jump-rtv-btn-${rma.id}`}
                            onClick={() => handleJumpToRtv(rma)}
                            title="Mở Nhập Hàng & Đặt Xưởng để lập phiếu trả hàng lỗi về xưởng"
                            className="whitespace-nowrap rounded-full border border-[#B45309]/40 bg-[#FFFBEB] px-2.5 py-1 text-[10px] font-semibold text-[#B45309] hover:bg-[#B45309] hover:text-white"
                          >
                            Trả hàng lỗi về xưởng
                          </button>
                        ) : null}
                        {canApprove ? (
                          <button
                            type="button"
                            disabled={busyAction === `approve-${rma.id}`}
                            onClick={() => void handleApproveRma(rma)}
                            className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-3 py-1 text-[10.5px] font-semibold text-[var(--adm-surface)] disabled:opacity-50"
                          >
                            {busyAction === `approve-${rma.id}`
                              ? '...'
                              : 'Duyệt'}
                          </button>
                        ) : canRunQc ? (
                          <button
                            type="button"
                            onClick={() => openQcDialog(rma)}
                            className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1 text-[10.5px] font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
                          >
                            {isUnfinishedQc ? 'Hoàn tất lại' : 'Kiểm định'}
                          </button>
                        ) : canCreateReplacement ? (
                          <button
                            type="button"
                            data-testid={`btn-create-replacement-${rma.id}`}
                            onClick={() => openReplacementDialog(rma)}
                            className="whitespace-nowrap rounded-full bg-[#15803D] px-3 py-1 text-[10.5px] font-semibold text-white"
                          >
                            + Tạo đơn đổi
                          </button>
                        ) : null}

                        <button
                          type="button"
                          onClick={() => {
                            setDetailRmaId(rma.id);
                            setReturnCarrierDraft(rma.returnCarrierCode || 'GHN');
                            setReturnTrackingDraft(rma.returnTrackingNumber || '');
                          }}
                          className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1 text-[10.5px] font-medium text-[var(--adm-text)] hover:border-[var(--adm-text)]"
                        >
                          Chi tiết
                        </button>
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
        page={rmasPag.page}
        pageSize={rmasPag.pageSize}
        totalItems={rmasPag.totalItems}
        onPageChange={rmasPag.setPage}
        onPageSizeChange={rmasPag.setPageSize}
        pageSizeOptions={rmasPag.pageSizeOptions}
        itemLabel="phiếu đổi trả"
      />

      {/* SLIDE-OVER RETURN / EXCHANGE DETAIL DRAWER */}
      {detailRma ? (() => {
        const isInstant =
          detailRma.exchangeMode === RmaExchangeMode.INSTANT_2WAY;
        const statusMeta = RMA_STATUS_STYLE[detailRma.status] ?? {
          label: detailRma.status,
          cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
        };
        const canApprove = detailRma.status === RmaStatus.RMA_REQUESTED;
        const canReject =
          detailRma.status === RmaStatus.RMA_REQUESTED ||
          detailRma.status === RmaStatus.RMA_APPROVED ||
          detailRma.status === RmaStatus.EXCHANGE_RESERVED ||
          detailRma.status === RmaStatus.QC_INSPECTING;
        const isUnfinishedQc = isUnfinishedQcStatus(detailRma.status);
        const canRunQc =
          isUnfinishedQc ||
          detailRma.status === RmaStatus.EXCHANGE_RESERVED ||
          detailRma.status === RmaStatus.INSTANT_2WAY_DISPATCHED ||
          detailRma.status === RmaStatus.RETURN_IN_TRANSIT ||
          detailRma.status === RmaStatus.QC_INSPECTING ||
          detailRma.status === RmaStatus.RMA_APPROVED;
        const isExchange =
          detailRma.type === RmaType.SIZE_EXCHANGE ||
          detailRma.type === RmaType.COLOR_EXCHANGE;
        const canCreateReplacement =
          isExchange &&
          !detailRma.replacementOrderId &&
          !detailRma.replacementOrderCode &&
          detailRma.status !== RmaStatus.RMA_REJECTED &&
          detailRma.status !== RmaStatus.QC_FAILED;
        const allPhotos = Array.from(
          new Set([
            ...(detailRma.evidencePhotoUrls ?? []),
            ...(detailRma.items?.flatMap((it) => it.evidencePhotoUrls ?? []) ??
              []),
          ]),
        );

        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Chi tiết phiếu đổi trả ${detailRma.rmaCode}`}
            className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs"
            onClick={(e) => {
              if (e.target === e.currentTarget) setDetailRmaId(null);
            }}
          >
            <div className="flex h-full w-full max-w-xl flex-col bg-[var(--adm-surface)] text-[var(--adm-text)] shadow-2xl">
              <div className="flex items-start justify-between gap-3 border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-6 py-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="font-mono text-lg font-bold">
                      {detailRma.rmaCode}
                    </h4>
                    <span
                      className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium ${statusMeta.cls}`}
                    >
                      {statusMeta.label}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-[var(--adm-text-muted)]">
                    {RMA_TYPE_LABELS[detailRma.type]} · Lý do:{' '}
                    <strong>{RMA_REASON_LABELS[detailRma.reasonCode]}</strong> ·{' '}
                    {isInstant ? 'Đổi 2 chiều tức thì' : 'Kiểm tra tại kho'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setDetailRmaId(null)}
                  className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-xs"
                >
                  Đóng ✕
                </button>
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto p-6 text-xs">
                {/* 4-Step Visual Progress Stepper */}
                {(() => {
                  const prog = resolveRmaFourStepProgress(detailRma);
                  return (
                    <div
                      data-testid="rma-drawer-4step-stepper"
                      className="grid grid-cols-4 gap-1.5 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3"
                    >
                      {prog.steps.map((stepLabel, idx) => {
                        const stepNo = idx + 1;
                        const active = stepNo <= prog.currentStep;
                        return (
                          <div
                            key={stepLabel}
                            className={`rounded-xl border px-2.5 py-2 text-center text-[10.5px] font-semibold ${
                              prog.rejected && stepNo === prog.currentStep
                                ? 'border-[#C81E1E] bg-[#FEF2F2] text-[#C81E1E]'
                                : active
                                  ? 'border-[#15803D]/40 bg-[#ECFDF5] text-[#15803D]'
                                  : 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)]'
                            }`}
                          >
                            {stepLabel}
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}

                <div className="flex flex-wrap gap-2">
                  {detailRma.orderCode ? (
                    <button
                      type="button"
                      onClick={() => {
                        setDetailRmaId(null);
                        onJumpToOrderCode(detailRma.orderCode!);
                      }}
                      className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1 font-mono text-[11px] text-[var(--adm-text)] hover:border-[var(--adm-text)]"
                    >
                      Xem đơn gốc: {detailRma.orderCode} →
                    </button>
                  ) : null}
                  {detailRma.replacementOrderCode ? (
                    <button
                      type="button"
                      onClick={() => {
                        setDetailRmaId(null);
                        onJumpToOrderCode(detailRma.replacementOrderCode!);
                      }}
                      className="rounded-full border border-[#15803D]/35 bg-[#ECFDF5] px-3 py-1 font-mono text-[11px] font-semibold text-[#15803D]"
                    >
                      Xem đơn đổi mới: {detailRma.replacementOrderCode} →
                    </button>
                  ) : null}
                  {detailRma.reasonCode === RmaReasonCode.LOI_SAN_XUAT ? (
                    <button
                      type="button"
                      data-testid="rma-drawer-jump-rtv-btn"
                      onClick={() => {
                        setDetailRmaId(null);
                        handleJumpToRtv(detailRma);
                      }}
                      className="rounded-full border border-[#B45309]/40 bg-[#FFFBEB] px-3 py-1 text-[11px] font-semibold text-[#B45309] hover:bg-[#B45309] hover:text-white"
                    >
                      Trả hàng lỗi về xưởng
                    </button>
                  ) : null}
                </div>

                {/* Return Tracking Number Input (Customer -> Warehouse) */}
                <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                    Mã vận đơn chiều khách gửi hàng về kho / xưởng
                  </p>
                  <div className="mt-2 grid gap-2 sm:grid-cols-[130px_1fr]">
                    <select
                      aria-label="Hãng vận chuyển chiều gửi hoàn"
                      value={returnCarrierDraft}
                      onChange={(e) => setReturnCarrierDraft(e.target.value)}
                      className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1.5 text-xs"
                    >
                      <option value="GHN">GHN</option>
                      <option value="GHTK">GHTK</option>
                      <option value="VIETTEL_POST">ViettelPost</option>
                      <option value="SELF_RETURN">Khách mang tới quầy</option>
                    </select>
                    <input
                      type="text"
                      data-testid="rma-return-tracking-input"
                      value={returnTrackingDraft}
                      onChange={(e) => setReturnTrackingDraft(e.target.value)}
                      placeholder="Nhập mã vận đơn khách gửi về (VD: GHN-RET-2026...)"
                      className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 font-mono text-xs"
                    />
                  </div>
                </div>

                {/* Amounts summary */}
                <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                    Thông tin đổi / trả
                  </p>
                  <dl className="mt-2 grid gap-2 sm:grid-cols-2">
                    <div>
                      <dt className="text-[var(--adm-text-muted)]">Số lượng</dt>
                      <dd className="font-semibold">{detailRma.qty} sản phẩm</dd>
                    </div>
                    <div>
                      <dt className="text-[var(--adm-text-muted)]">Hoàn dự kiến / Lệch giá</dt>
                      <dd className="font-mono font-semibold tabular-nums">
                        {detailRma.refundAmountVnd != null
                          ? FORMAT_VND(detailRma.refundAmountVnd)
                          : typeof detailRma.priceDifferenceVnd === 'number' &&
                              detailRma.priceDifferenceVnd !== 0
                            ? FORMAT_VND(detailRma.priceDifferenceVnd)
                            : 'Đổi ngang giá (0₫)'}
                      </dd>
                    </div>
                  </dl>
                </div>

                {/* Multi-line items */}
                {detailRma.items && detailRma.items.length > 0 ? (
                  <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4">
                    <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                      Sản phẩm yêu cầu đổi / trả ({detailRma.items.length})
                    </p>
                    <div className="mt-2.5 space-y-2">
                      {detailRma.items.map((item) => (
                        <div
                          key={item.id}
                          className="flex items-center gap-2.5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-[11px]"
                        >
                          <OrderGarmentThumb
                            skuId={item.skuId}
                            skuCode={item.skuCode}
                            alt={item.productName}
                            skuLookupMap={skuLookupMap}
                          />
                          <div className="min-w-0">
                            <span className="font-semibold text-[var(--adm-text)]">
                              {item.productName ||
                                item.skuCode ||
                                item.skuId.slice(0, 14)}
                            </span>{' '}
                            × <strong>{item.qty}</strong>
                            {item.reason ? ` (${item.reason})` : ''}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {/* Evidence photos */}
                {allPhotos.length > 0 ? (
                  <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4">
                    <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                      Ảnh chứng cứ khách gửi ({allPhotos.length}) — bấm để phóng to
                    </p>
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      {allPhotos.map((url, idx) => (
                        <button
                          key={`${detailRma.id}-photo-${idx}`}
                          type="button"
                          onClick={() => setLightboxUrl(url)}
                          className="group h-20 w-20 overflow-hidden rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)]"
                        >
                          <img
                            src={url}
                            alt={`Ảnh chứng cứ ${detailRma.rmaCode} #${idx + 1}`}
                            className="h-full w-full object-cover transition-transform group-hover:scale-105"
                          />
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                {detailRma.customerNote ? (
                  <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3.5 text-xs text-[var(--adm-text-muted)]">
                    <strong>Ghi chú của khách:</strong> &ldquo;
                    {detailRma.customerNote}&rdquo;
                  </div>
                ) : null}

                {detailRma.rejectionReason ? (
                  <div className="rounded-2xl border border-[#C81E1E]/35 bg-[#FEF2F2] p-3.5 text-xs text-[#C81E1E]">
                    <strong>Lý do từ chối đã gửi khách:</strong> &ldquo;
                    {detailRma.rejectionReason}&rdquo;
                  </div>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-6 py-4">
                {detailRma.type === RmaType.RETURN_REFUND && isUnfinishedQc ? (
                  <button
                    type="button"
                    data-testid={`btn-rma-jump-refund-${detailRma.id}`}
                    onClick={() => {
                      const target = detailRma;
                      setDetailRmaId(null);
                      handleJumpToRefund(target);
                    }}
                    className="rounded-full bg-[#1D4ED8] px-4 py-1.5 text-[11px] font-semibold text-white hover:opacity-90"
                  >
                    Chuyển Hoàn tiền ({detailRma.refundAmountVnd != null ? FORMAT_VND(detailRma.refundAmountVnd) : 'Sổ quỹ'})
                  </button>
                ) : null}
                {canReject ? (
                  <button
                    type="button"
                    data-testid={`btn-reject-rma-${detailRma.id}`}
                    onClick={() => {
                      setRejectingRma(detailRma);
                      setRejectRmaReason('');
                    }}
                    className="rounded-full border border-[#C81E1E]/35 bg-[var(--adm-surface)] px-4 py-1.5 text-[11px] font-semibold text-[#C81E1E] hover:bg-[#C81E1E] hover:text-white"
                  >
                    Từ chối đổi trả
                  </button>
                ) : null}
                {canApprove ? (
                  <button
                    type="button"
                    disabled={busyAction === `approve-${detailRma.id}`}
                    onClick={() => void handleApproveRma(detailRma, true)}
                    className="rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)] disabled:opacity-50"
                  >
                    {busyAction === `approve-${detailRma.id}`
                      ? 'Đang duyệt...'
                      : 'Duyệt phiếu'}
                  </button>
                ) : null}
                {canCreateReplacement ? (
                  <button
                    type="button"
                    data-testid={`btn-create-replacement-${detailRma.id}`}
                    onClick={() => openReplacementDialog(detailRma)}
                    className="rounded-full bg-[#15803D] px-4 py-1.5 text-[11px] font-semibold text-white hover:opacity-90"
                  >
                    + Tạo đơn đổi mới
                  </button>
                ) : null}
                {canRunQc ? (
                  <button
                    type="button"
                    onClick={() => openQcDialog(detailRma)}
                    className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-1.5 text-[11px] font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
                  >
                    {isUnfinishedQc
                      ? 'Hoàn tất lại phiếu hoàn'
                      : 'Kiểm định hàng hoàn (3 tiêu chí)'}
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        );
      })() : null}

      {/* LIGHTBOX FOR EVIDENCE PHOTOS */}
      {lightboxUrl ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Xem ảnh chứng cứ RMA"
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-h-[90vh] max-w-3xl overflow-hidden rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-3 shadow-2xl"
          >
            <img
              src={lightboxUrl}
              alt="Ảnh chứng cứ RMA phóng lớn"
              className="max-h-[80vh] w-auto rounded-2xl object-contain"
            />
            <div className="mt-2 flex justify-end">
              <button
                type="button"
                onClick={() => setLightboxUrl(null)}
                className="rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-xs text-[var(--adm-surface)]"
              >
                Đóng ảnh
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* MODAL: TẠO ĐƠN GỬI HÀNG ĐỔI */}
      {replacingRma ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Tạo đơn gửi bù hàng đổi"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <form
            onSubmit={handleCreateReplacement}
            className="w-full max-w-md rounded-xl border border-emerald-500/35 bg-[var(--adm-surface-subtle)] p-6 text-xs shadow-2xl"
          >
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-emerald-700 dark:text-emerald-300">
              Đơn gửi bù hàng đổi · {replacingRma.rmaCode}
            </p>
            <h3 className="font-editorial mt-1 text-2xl text-[var(--adm-text)]">
              Tạo Đơn Gửi Hàng Đổi Mới
            </h3>
            <p className="mt-1 text-[var(--adm-text-muted)]">
              Hệ thống tự động giữ tồn sản phẩm đổi mới và tạo đơn gửi bù liên
              kết trực tiếp với đơn hàng gốc.
            </p>

            <div className="mt-4 space-y-3">
              <label className="block">
                <span className="uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Kho xuất hàng đổi
                </span>
                <select
                  value={replaceWarehouseCode}
                  onChange={(e) => setReplaceWarehouseCode(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
                >
                  {warehouses.map((wh) => (
                    <option key={wh.code} value={wh.code}>
                      {formatWarehouseLabel(wh.code, warehouses)}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Hãng vận chuyển
                </span>
                <select
                  value={replaceCarrier}
                  onChange={(e) =>
                    setReplaceCarrier(e.target.value as ShippingMethod)
                  }
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
                >
                  {Object.values(ShippingMethod).map((sm) => (
                    <option key={sm} value={sm}>
                      {SHIPPING_METHOD_LABELS[sm]}
                    </option>
                  ))}
                </select>
              </label>

              <div className="space-y-1.5">
                <span className="uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Chọn biến thể Màu / Kích cỡ đổi mới (tồn kho thời gian thực)
                </span>
                <input
                  type="search"
                  value={replaceSkuSearch}
                  onChange={(e) => setReplaceSkuSearch(e.target.value)}
                  placeholder="Lọc nhanh tên mẫu, mã SKU, màu, kích cỡ..."
                  className="w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 text-xs"
                />
                <select
                  data-testid="rma-replace-variant-select"
                  value={replaceTargetSkuId}
                  onChange={(e) => setReplaceTargetSkuId(e.target.value)}
                  className="w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
                >
                  <option value="">
                    -- Giữ sản phẩm từ yêu cầu đổi trả (
                    {replacingRma.targetSkuId ||
                      replacingRma.items?.[0]?.skuCode ||
                      'mặc định'}
                    ) --
                  </option>
                  {replacementVariantOptions.map((sku) => (
                    <option key={sku.skuId} value={sku.skuId}>
                      {sku.isSameProduct ? '[Cùng mẫu] ' : ''}
                      {sku.productName || sku.skuCode} ·{' '}
                      {cleanOrderColorName(sku.colorName)}/
                      {sku.sizeCode} ({sku.skuCode}) — Tồn sẵn tại{' '}
                      {formatWarehouseLabel(replaceWarehouseCode, warehouses)}:{' '}
                      {sku.whAvl}
                    </option>
                  ))}
                </select>
              </div>

              <label className="block">
                <span className="uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Ghi chú điều phối
                </span>
                <input
                  type="text"
                  value={replaceNote}
                  onChange={(e) => setReplaceNote(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
                />
              </label>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setReplacingRma(null)}
                className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-[var(--adm-text-muted)]"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={busyAction === `replace-${replacingRma.id}`}
                className="rounded-full bg-[#15803D] px-5 py-2 font-semibold text-white disabled:opacity-50"
              >
                {busyAction === `replace-${replacingRma.id}`
                  ? 'Đang tạo đơn...'
                  : 'Xác nhận tạo đơn đổi'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MODAL: Từ chối phiếu đổi trả */}
      {rejectingRma ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Từ chối yêu cầu đổi trả"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <form
            onSubmit={handleConfirmRejectRma}
            className="w-full max-w-md rounded-xl border border-[#C81E1E]/35 bg-[var(--adm-surface-subtle)] p-6 shadow-2xl"
          >
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#C81E1E]">
              Từ chối phiếu đổi trả · {rejectingRma.rmaCode}
            </p>
            <h3 className="font-editorial mt-1 text-2xl text-[var(--adm-text)]">
              Từ chối yêu cầu Đổi / Trả hàng
            </h3>
            <label className="mt-4 block text-xs">
              <span className="uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                Lý do từ chối gửi khách hàng (Bắt buộc)
              </span>
              <textarea
                rows={3}
                required
                minLength={2}
                value={rejectRmaReason}
                onChange={(e) => setRejectRmaReason(e.target.value)}
                placeholder="VD: Sản phẩm vượt quá thời hạn đổi cỡ 14 ngày hoặc đã tháo tem niêm phong..."
                className="mt-1 w-full rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-3 text-xs"
              />
            </label>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRejectingRma(null)}
                className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-xs text-[var(--adm-text-muted)]"
              >
                Đóng
              </button>
              <button
                type="submit"
                disabled={busyAction === `reject-rma-${rejectingRma.id}`}
                className="rounded-full bg-[#C81E1E] px-5 py-2 text-xs font-semibold text-white disabled:opacity-50"
              >
                {busyAction === `reject-rma-${rejectingRma.id}`
                  ? 'Đang xử lý...'
                  : 'Xác nhận từ chối phiếu'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MODAL: Bảng kiểm 3 tiêu chí nhận hàng hoàn */}
      {qcRma ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Biểu mẫu Kiểm định hàng hoàn 3 tiêu chí"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-lg rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-6 shadow-2xl">
            <div className="flex items-start justify-between gap-3 border-b border-[var(--adm-border)] pb-4">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Kiểm định hàng hoàn · {qcRma.rmaCode}
                </p>
                <h3 className="font-editorial mt-1 text-2xl text-[var(--adm-text)]">
                  Bảng kiểm 3 tiêu chí &amp; Kho nhập hoàn
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setQcRma(null)}
                className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-xs text-[var(--adm-text-muted)]"
              >
                Đóng
              </button>
            </div>

            <div className="mt-5 space-y-3 text-xs">
              <label className="block">
                <span className="text-[11px] uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                  Kho tiếp nhận hàng hoàn *
                </span>
                <select
                  value={qcWarehouseCode}
                  onChange={(e) => setQcWarehouseCode(e.target.value)}
                  data-testid="rma-qc-warehouse-select"
                  className="mt-1 w-full rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 text-xs"
                >
                  {warehouses.map((wh) => (
                    <option key={wh.code} value={wh.code}>
                      {formatWarehouseLabel(wh.code, warehouses)}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3">
                <input
                  type="checkbox"
                  checked={tagsIntact}
                  onChange={(e) => {
                    setTagsIntact(e.target.checked);
                    setQcPassedOverride(null);
                  }}
                  className="h-4 w-4 accent-[var(--adm-text)]"
                />
                <strong className="text-[var(--adm-text)]">
                  1. Còn nguyên tem mác / niêm phong sản phẩm
                </strong>
              </label>

              <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3">
                <input
                  type="checkbox"
                  checked={unwashed}
                  onChange={(e) => {
                    setUnwashed(e.target.checked);
                    setQcPassedOverride(null);
                  }}
                  className="h-4 w-4 accent-[var(--adm-text)]"
                />
                <strong className="text-[var(--adm-text)]">
                  2. Chưa qua giặt ủi / chưa chỉnh sửa phom dáng
                </strong>
              </label>

              <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3">
                <input
                  type="checkbox"
                  checked={noStainsOrOdor}
                  onChange={(e) => {
                    setNoStainsOrOdor(e.target.checked);
                    setQcPassedOverride(null);
                  }}
                  className="h-4 w-4 accent-[var(--adm-text)]"
                />
                <strong className="text-[var(--adm-text)]">
                  3. Không bám vết bẩn / không ám mùi lạ
                </strong>
              </label>

              <div className="flex items-center justify-between rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-4 py-3">
                <span className="font-medium text-[var(--adm-text)]">
                  Kết luận kiểm định:
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setQcPassedOverride(true)}
                    className={`rounded-full px-3.5 py-1 font-medium ${
                      computedQcPassed
                        ? 'bg-[#15803D] text-white'
                        : 'border border-emerald-500/35 bg-[var(--adm-surface)] text-emerald-700 dark:text-emerald-300'
                    }`}
                  >
                    Đạt kiểm định
                  </button>
                  <button
                    type="button"
                    onClick={() => setQcPassedOverride(false)}
                    className={`rounded-full px-3.5 py-1 font-medium ${
                      !computedQcPassed
                        ? 'bg-[#C81E1E] text-white'
                        : 'border border-rose-500/35 bg-[var(--adm-surface)] text-rose-700 dark:text-rose-300'
                    }`}
                  >
                    Không đạt kiểm định
                  </button>
                </div>
              </div>

              <label className="block">
                <span className="text-[11px] uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                  Mã vận đơn khách gửi về (nếu có)
                </span>
                <input
                  type="text"
                  value={returnTrackingDraft}
                  onChange={(e) => setReturnTrackingDraft(e.target.value)}
                  placeholder="VD: GHN-RET-2026..."
                  className="mt-1 w-full rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2 font-mono text-xs"
                />
              </label>

              <label className="block">
                <span className="text-[11px] uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                  Ghi chú kiểm định viên
                </span>
                <textarea
                  rows={2}
                  value={inspectorNote}
                  onChange={(e) => setInspectorNote(e.target.value)}
                  placeholder="Ghi nhận tình trạng sợi vải, tem mác hoặc lỗi sản xuất..."
                  className="mt-1 w-full rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-3 text-xs"
                />
              </label>
            </div>

            <div className="mt-5 flex flex-wrap justify-between gap-2.5">
              <div>
                {qcRma.reasonCode === RmaReasonCode.LOI_SAN_XUAT ? (
                  <button
                    type="button"
                    onClick={() => {
                      const target = qcRma;
                      setQcRma(null);
                      handleJumpToRtv(target);
                    }}
                    className="rounded-full border border-amber-500/40 bg-amber-500/15 px-4 py-2 text-xs font-semibold text-amber-800 dark:text-amber-300"
                  >
                    Trả hàng lỗi về xưởng
                  </button>
                ) : null}
              </div>
              <div className="flex gap-2.5">
                <button
                  type="button"
                  onClick={() => setQcRma(null)}
                  className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-xs text-[var(--adm-text-muted)]"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={busyAction === `qc-${qcRma.id}`}
                  onClick={() => void handleSubmitQc()}
                  className="rounded-full bg-[var(--adm-text)] px-6 py-2 text-xs font-semibold text-[var(--adm-surface)] disabled:opacity-50"
                >
                  {busyAction === `qc-${qcRma.id}`
                    ? 'Đang xử lý...'
                    : 'Xác nhận hoàn tất kiểm định'}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* SLIDE-OVER DRAWER: Tạo phiếu Đổi trả 14 ngày / Bảo hành sửa chữa 365 ngày */}
      <AdminModalShell
        open={createOpen}
        layout="drawer"
        eyebrow=""
        ariaLabel="Tạo phiếu đổi trả hoặc bảo hành 365 ngày"
        testId="create-rma-warranty-modal"
        maxWidthClassName="max-w-lg"
        title="Tạo phiếu đổi trả / bảo hành"
        onClose={() => setCreateOpen(false)}
        onSubmit={handleCreateRmaTicket}
        cancelLabel="Hủy"
        submitLabel="Xác nhận tạo phiếu"
        submittingLabel="Đang tạo phiếu..."
        submitting={busyAction === 'create-rma'}
      >
        <div className="flex-1 space-y-3.5 overflow-y-auto px-6 py-5 text-xs">
          <label className="block">
            <span className="font-semibold text-[var(--adm-text)]">
              1. Loại phiếu hậu mãi
            </span>
            <select
              data-testid="create-rma-type-select"
              value={createType}
              onChange={(e) => setCreateType(e.target.value as RmaType)}
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
            >
              {Object.values(RmaType).map((t) => (
                <option key={t} value={t}>
                  {RMA_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </label>

          {createType === RmaType.WARRANTY_REPAIR ? (
            <p className="rounded-xl border border-blue-500/35 bg-blue-500/15 px-3 py-2 text-[11px] text-blue-800 dark:text-blue-200">
              <strong>Bảo hành sửa chữa 365 ngày:</strong> Hỗ trợ trong 365
              ngày kể từ ngày giao hàng, không trừ tồn kho sản phẩm mới và không
              phát sinh hoàn tiền.
            </p>
          ) : null}

          <label className="block">
            <span className="flex items-center justify-between font-semibold text-[var(--adm-text)]">
              <span>2. Tìm nhanh đơn hàng đã giao</span>
              {searchingServerOrders ? (
                <span className="font-mono text-[10px] font-normal text-[var(--adm-text-muted)]">
                  Đang tìm trên máy chủ...
                </span>
              ) : null}
            </span>
            <input
              type="search"
              data-testid="create-rma-order-search-input"
              value={createOrderQuery}
              onChange={(e) => setCreateOrderQuery(e.target.value)}
              placeholder="Nhập mã đơn (ORD-...), tên người nhận hoặc SĐT..."
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
            />
          </label>

          <label className="block">
            <span className="font-semibold text-[var(--adm-text)]">
              3. Chọn đơn hàng cần hỗ trợ
            </span>
            <select
              value={selectedCreateOrder?.id ?? ''}
              onChange={(e) => {
                const nextOrd = eligibleOrders.find(
                  (o) => o.id === e.target.value,
                );
                setCreateOrderId(e.target.value);
                setCreateItemId(nextOrd?.items[0]?.id ?? '');
              }}
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 font-mono text-xs"
            >
              {eligibleOrders.length === 0 ? (
                <option value="">
                  -- Nhập mã đơn hoặc SĐT ở trên để tìm đơn đã giao --
                </option>
              ) : (
                eligibleOrders.map((ord) => (
                  <option key={ord.id} value={ord.id}>
                    {ord.orderCode} ·{' '}
                    {ord.shippingAddress?.recipientName || 'Khách lẻ'}
                    {ord.shippingAddress?.phone
                      ? ` (${ord.shippingAddress.phone})`
                      : ''}
                  </option>
                ))
              )}
            </select>
          </label>

          {(() => {
            const chosenItem =
              selectedCreateOrder?.items.find((it) => it.id === createItemId) ??
              selectedCreateOrder?.items[0] ??
              null;
            return chosenItem ? (
              <div className="flex items-center gap-3 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-2.5">
                <OrderGarmentThumb
                  skuId={chosenItem.skuId}
                  skuCode={chosenItem.skuCode}
                  alt={chosenItem.productName}
                  skuLookupMap={skuLookupMap}
                />
                <div className="min-w-0">
                  <p className="truncate font-semibold text-[var(--adm-text)]">
                    {chosenItem.productName}
                  </p>
                  <p className="text-[11px] text-[var(--adm-text-muted)]">
                    {cleanOrderColorName(chosenItem.colorName)} · Size{' '}
                    {chosenItem.sizeCode} · Đã mua: {chosenItem.qty} chiếc
                  </p>
                </div>
              </div>
            ) : null;
          })()}

          <div className="grid grid-cols-[1fr_92px] gap-2.5">
            <label className="block">
              <span className="font-semibold text-[var(--adm-text)]">
                4. Sản phẩm trong đơn
              </span>
              <select
                value={createItemId}
                onChange={(e) => setCreateItemId(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
              >
                {(selectedCreateOrder?.items ?? []).map((it) => (
                  <option key={it.id} value={it.id}>
                    {it.productName} ({cleanOrderColorName(it.colorName)}/
                    {it.sizeCode}) ×{it.qty}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="font-semibold text-[var(--adm-text)]">
                5. Số lượng
              </span>
              <input
                type="number"
                min={1}
                max={20}
                value={createQty}
                onChange={(e) => setCreateQty(Number(e.target.value))}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 font-mono text-xs tabular-nums"
              />
            </label>
          </div>

          <label className="block">
            <span className="font-semibold text-[var(--adm-text)]">
              6. Lý do đổi trả / bảo hành
            </span>
            <select
              value={createReason}
              onChange={(e) => setCreateReason(e.target.value as RmaReasonCode)}
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
            >
              {Object.values(RmaReasonCode).map((rc) => (
                <option key={rc} value={rc}>
                  {RMA_REASON_LABELS[rc]}
                </option>
              ))}
            </select>
          </label>

          <div className="grid grid-cols-[140px_1fr] gap-2.5">
            <label className="block">
              <span className="font-semibold text-[var(--adm-text)]">
                7. ĐVVC gửi hoàn
              </span>
              <select
                aria-label="Hãng vận chuyển gửi hoàn"
                value={createReturnCarrier}
                onChange={(e) => setCreateReturnCarrier(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-2 text-xs"
              >
                <option value="GHN">GHN</option>
                <option value="GHTK">GHTK</option>
                <option value="VIETTEL_POST">Viettel Post</option>
                <option value="SELF_RETURN">Mang tới cửa hàng</option>
              </select>
            </label>
            <label className="block">
              <span className="font-semibold text-[var(--adm-text)]">
                8. Mã vận đơn khách gửi về (tùy chọn)
              </span>
              <input
                type="text"
                value={createReturnTracking}
                onChange={(e) => setCreateReturnTracking(e.target.value)}
                placeholder="VD: GHN-RET-2026..."
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 font-mono text-xs"
              />
            </label>
          </div>

          <label className="block">
            <span className="font-semibold text-[var(--adm-text)]">
              9. Ghi chú tình trạng sản phẩm
            </span>
            <textarea
              rows={3}
              value={createNote}
              onChange={(e) => setCreateNote(e.target.value)}
              placeholder="Ghi chú tình trạng đường may, khóa kéo, kích cỡ cần đổi hoặc yêu cầu khách..."
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-2.5 text-xs"
            />
          </label>
        </div>
      </AdminModalShell>
    </section>
  );
}
