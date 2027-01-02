'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BiExportFormat,
  BiExportScope,
  CANONICAL_PO_STATUSES,
  InventoryLedgerReason,
  OrderStatus,
  Permission,
  RmaType,
  canReadCostPrice,
  normalizeCanonicalPoStatus,
  type BiPnlWaterfallResponseDto,
  type CanonicalPoStatus,
  type GoodsReceiptDTO,
  type InventoryLedgerEntryDto,
  type OrderDTO,
  type PurchaseOrderDTO,
  type RmaRequestDTO,
  type Role,
  type SupplierDTO,
} from '@atelier/contracts';
import { dispatchAdminNavigate } from '@/lib/admin-cross-tab-intent';
import {
  adminFetch,
  adminFetchBlob,
  downloadUtf8BomCsv,
  extractList,
  hasAdminPermission,
  triggerBlobDownload,
} from '@/lib/api-client';
import {
  formatDateTimeVi as formatDateTime,
  formatVnd,
} from '@/lib/admin-format';
import { emitPortalToast } from '../PortalToastBanner';
import {
  fetchCanonicalBiPnlWaterfall,
  type BiFilterState,
} from './bi/bi-utils';
import {
  CANONICAL_PO_STATUS_BADGES,
} from './procurement/procurement-utils';
import {
  buildReportsAdminInventoryLedgerUrl,
  buildReportsAdminOrdersUrl,
  buildReportsAdminRmaUrl,
  extractServerPaginatedPayload,
} from './procurement/procurement-wave2-utils';

export interface ReportsReconciliationTabProps {
  roles: readonly Role[];
  darkMode?: boolean;
  filters?: Partial<BiFilterState>;
  onOpenCopilotWithPrompt?: (prompt: string) => void;
}

type OrderReconcileGroupKey =
  | 'PAID_DELIVERED'
  | 'AWAITING_PAYMENT'
  | 'CANCELLED_LATE';

function classifyOrderBucket(status: OrderStatus): OrderReconcileGroupKey {
  if (
    status === OrderStatus.CONFIRMED ||
    status === OrderStatus.PACKING ||
    status === OrderStatus.SHIPPED ||
    status === OrderStatus.DELIVERED ||
    status === OrderStatus.COMPLETED
  ) {
    return 'PAID_DELIVERED';
  }
  if (
    status === OrderStatus.AWAITING_PAYMENT ||
    status === OrderStatus.PENDING_RESERVATION
  ) {
    return 'AWAITING_PAYMENT';
  }
  return 'CANCELLED_LATE';
}

function computePoTotalVnd(po: PurchaseOrderDTO): number | null {
  if (typeof po.totalCostVnd === 'number' && Number.isFinite(po.totalCostVnd)) {
    return po.totalCostVnd;
  }
  const hasLineCost = po.items.some((it) => typeof it.unitCostVnd === 'number');
  if (!hasLineCost) return null;
  return po.items.reduce(
    (sum, it) =>
      sum + (it.lineCostVnd ?? (it.unitCostVnd ?? 0) * it.orderedQty),
    0,
  );
}

const LEDGER_REASON_VI: Record<InventoryLedgerReason, string> = {
  [InventoryLedgerReason.INITIAL_SEED]: 'Khởi tạo tồn',
  [InventoryLedgerReason.RESERVE]: 'Giữ chỗ (Reserve)',
  [InventoryLedgerReason.COMMIT]: 'Chốt đơn (Commit)',
  [InventoryLedgerReason.OUTBOUND_SHIP]: 'Xuất kho giao vận',
  [InventoryLedgerReason.RELEASE_EXPIRED]: 'Tự nhả hết hạn 15p',
  [InventoryLedgerReason.CANCEL_RELEASE]: 'Hủy giữ chỗ',
  [InventoryLedgerReason.GRN_INBOUND]: 'Nhập kho GRN',
  [InventoryLedgerReason.RMA_RESTOCK]: 'Hoàn kho RMA',
  [InventoryLedgerReason.OUTBOUND_RTV]: 'Xuất trả NCC (RTV)',
  [InventoryLedgerReason.SHRINKAGE_WRITE_OFF]: 'Hao hụt / Hư hỏng',
  [InventoryLedgerReason.ADJUSTMENT]: 'Điều chỉnh / Kiểm kê',
  [InventoryLedgerReason.TRANSFER_IN_TRANSIT]: 'Chuyển kho đi đường',
  [InventoryLedgerReason.TRANSFER_OUT]: 'Xuất chuyển kho',
  [InventoryLedgerReason.TRANSFER_IN]: 'Nhập chuyển kho',
};

const ORDER_STATUS_VI: Record<OrderStatus, string> = {
  [OrderStatus.PENDING_RESERVATION]: 'Chờ giữ tồn',
  [OrderStatus.FAILED_OUT_OF_STOCK]: 'Hết hàng',
  [OrderStatus.AWAITING_PAYMENT]: 'Chờ thanh toán',
  [OrderStatus.CONFIRMED]: 'Đã xác nhận TT',
  [OrderStatus.PACKING]: 'Đang đóng gói',
  [OrderStatus.SHIPPED]: 'Đang giao vận',
  [OrderStatus.DELIVERED]: 'Đã giao',
  [OrderStatus.COMPLETED]: 'Hoàn tất',
  [OrderStatus.CANCELLED]: 'Đã hủy',
  [OrderStatus.LATE_PAYMENT_NEEDS_REFUND]: 'TT trễ · Cần hoàn tiền',
};

export function ReportsReconciliationTab({
  roles,
  darkMode = false,
  filters,
  onOpenCopilotWithPrompt,
}: ReportsReconciliationTabProps) {
  const canReadOrders = hasAdminPermission(roles, Permission.ORDER_READ);
  const canReadPo = hasAdminPermission(roles, Permission.INVENTORY_PO_READ);
  const canReadInventory = hasAdminPermission(
    roles,
    Permission.INVENTORY_STOCK_READ,
  );
  const showCostPrice = canReadCostPrice(roles);

  const [orders, setOrders] = useState<OrderDTO[]>([]);
  const [ordersServerTotal, setOrdersServerTotal] = useState<number | null>(
    null,
  );
  const [rmas, setRmas] = useState<RmaRequestDTO[]>([]);
  const [rmasServerTotal, setRmasServerTotal] = useState<number | null>(null);
  const [purchaseOrders, setPurchaseOrders] = useState<PurchaseOrderDTO[]>([]);
  const [goodsReceipts, setGoodsReceipts] = useState<GoodsReceiptDTO[]>([]);
  const [suppliers, setSuppliers] = useState<SupplierDTO[]>([]);
  const [ledger, setLedger] = useState<InventoryLedgerEntryDto[]>([]);
  const [ledgerServerTotal, setLedgerServerTotal] = useState<number | null>(
    null,
  );
  const [pnlWaterfall, setPnlWaterfall] =
    useState<BiPnlWaterfallResponseDto | null>(null);
  const [exportingFormat, setExportingFormat] = useState<BiExportFormat | null>(
    null,
  );

  const [loading, setLoading] = useState(true);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const loadReports = useCallback(
    async (notify = false) => {
      setLoading(true);
      setErrorBanner(null);

      const [pnlRes, ordRes, rmaRes, poRes, grnRes, supRes, ledRes] =
        await Promise.all([
          fetchCanonicalBiPnlWaterfall(roles, filters ?? {}, 15_000),
          canReadOrders
            ? adminFetch<unknown>(buildReportsAdminOrdersUrl(1, 100))
            : Promise.resolve(null),
          canReadOrders
            ? adminFetch<unknown>(buildReportsAdminRmaUrl(1, 100))
            : Promise.resolve(null),
          canReadPo
            ? adminFetch<unknown>(
                '/api/v1/admin/procurement/purchase-orders',
              )
            : Promise.resolve(null),
          canReadPo
            ? adminFetch<unknown>(
                '/api/v1/admin/procurement/goods-receipts',
              )
            : Promise.resolve(null),
          canReadPo
            ? adminFetch<unknown>('/api/v1/admin/procurement/suppliers')
            : Promise.resolve(null),
          canReadInventory
            ? adminFetch<unknown>(buildReportsAdminInventoryLedgerUrl(1, 100))
            : Promise.resolve(null),
        ]);

      if (pnlRes?.ok && pnlRes.data) {
        setPnlWaterfall(pnlRes.data);
      }
      if (ordRes?.ok) {
        const parsed = extractServerPaginatedPayload<OrderDTO>(
          ordRes.data,
          ['items', 'orders', 'list'],
          1,
          100,
        );
        setOrders(parsed.items);
        setOrdersServerTotal(
          parsed.hasExplicitServerTotal ? parsed.total : null,
        );
      }
      if (rmaRes?.ok) {
        const parsed = extractServerPaginatedPayload<RmaRequestDTO>(
          rmaRes.data,
          ['items', 'rmas', 'requests', 'list'],
          1,
          100,
        );
        setRmas(parsed.items);
        setRmasServerTotal(parsed.hasExplicitServerTotal ? parsed.total : null);
      }
      if (poRes?.ok) {
        setPurchaseOrders(
          extractList<PurchaseOrderDTO>(poRes.data, [
            'items',
            'purchaseOrders',
            'list',
          ]),
        );
      }
      if (grnRes?.ok) {
        setGoodsReceipts(
          extractList<GoodsReceiptDTO>(grnRes.data, [
            'items',
            'goodsReceipts',
            'list',
          ]),
        );
      }
      if (supRes?.ok) {
        setSuppliers(
          extractList<SupplierDTO>(supRes.data, ['items', 'suppliers', 'list']),
        );
      }
      if (ledRes?.ok) {
        const parsed = extractServerPaginatedPayload<InventoryLedgerEntryDto>(
          ledRes.data,
          ['items', 'ledger', 'list'],
          1,
          100,
        );
        setLedger(parsed.items);
        setLedgerServerTotal(
          parsed.hasExplicitServerTotal ? parsed.total : null,
        );
      }

      if (
        !ordRes?.ok &&
        !poRes?.ok &&
        !ledRes?.ok &&
        !pnlRes?.ok
      ) {
        setErrorBanner(
          'Chưa thể kết nối nguồn báo cáo doanh thu, PO mua hàng và sổ cái tồn kho từ BFF (:4000).',
        );
      }

      setLastSyncedAt(new Date().toISOString());
      setLoading(false);

      if (notify) {
        emitPortalToast({
          kind: 'success',
          title: 'BÁO CÁO & ĐỐI SOÁT',
          message:
            'Đã làm mới số liệu đối soát P&L SQL, Đơn hàng, PO 6 bước và Sổ cái kho.',
        });
      }
    },
    [roles, filters, canReadOrders, canReadPo, canReadInventory],
  );

  useEffect(() => {
    void loadReports(false);
  }, [loadReports]);

  const supplierMap = useMemo(() => {
    const map = new Map<string, SupplierDTO>();
    for (const s of suppliers) map.set(s.id, s);
    return map;
  }, [suppliers]);

  const grnCountByPoId = useMemo(() => {
    const map = new Map<
      string,
      { count: number; accepted: number; rejected: number }
    >();
    for (const grn of goodsReceipts) {
      const prev = map.get(grn.poId) ?? { count: 0, accepted: 0, rejected: 0 };
      prev.count += 1;
      prev.accepted += grn.totalAcceptedQty;
      prev.rejected += grn.totalRejectedQty;
      map.set(grn.poId, prev);
    }
    return map;
  }, [goodsReceipts]);

  const canonicalPoStageSummary = useMemo(() => {
    const counts: Record<CanonicalPoStatus, { count: number; totalVnd: number }> = {
      PO_DRAFT: { count: 0, totalVnd: 0 },
      PO_SENT: { count: 0, totalVnd: 0 },
      PO_CONFIRMED: { count: 0, totalVnd: 0 },
      PARTIAL_GRN: { count: 0, totalVnd: 0 },
      COMPLETED: { count: 0, totalVnd: 0 },
      CANCELLED: { count: 0, totalVnd: 0 },
    };
    for (const po of purchaseOrders) {
      const stage = normalizeCanonicalPoStatus(po.status);
      counts[stage].count += 1;
      const cost = computePoTotalVnd(po);
      if (cost !== null) counts[stage].totalVnd += cost;
    }
    return counts;
  }, [purchaseOrders]);

  const financialSummary = useMemo(() => {
    const paidOrders = orders.filter(
      (o) => classifyOrderBucket(o.status) === 'PAID_DELIVERED',
    );
    const fallbackGmvVnd = paidOrders.reduce(
      (sum, o) => sum + o.totalAmountVnd,
      0,
    );
    const fallbackDiscountVnd = paidOrders.reduce(
      (sum, o) => sum + o.voucherDiscountVnd + o.comboDiscountVnd,
      0,
    );

    const canonicalWaterfallReady =
      pnlWaterfall !== null && pnlWaterfall.truncated === false;
    const effectiveOrderTotal = ordersServerTotal ?? orders.length;
    const gmvVnd = canonicalWaterfallReady
      ? pnlWaterfall.gmvVnd
      : fallbackGmvVnd;
    const netRevenueVnd = canonicalWaterfallReady
      ? pnlWaterfall.netRevenueVnd
      : Math.max(0, fallbackGmvVnd - fallbackDiscountVnd);
    const paidOrderCount = canonicalWaterfallReady
      ? pnlWaterfall.totalValidOrders
      : paidOrders.length;
    const totalOrderCount = canonicalWaterfallReady
      ? pnlWaterfall.totalValidOrders + pnlWaterfall.excludedNonRevenueOrders
      : effectiveOrderTotal;
    const aovVnd =
      paidOrderCount > 0 ? Math.round(netRevenueVnd / paidOrderCount) : 0;

    const rmaCount = rmasServerTotal ?? rmas.length;
    const rmaRatePct =
      paidOrderCount > 0
        ? Number(((rmaCount / paidOrderCount) * 100).toFixed(1))
        : effectiveOrderTotal > 0
          ? Number(((rmaCount / effectiveOrderTotal) * 100).toFixed(1))
          : 0;
    const sizeExchangeCount = rmas.filter(
      (r) => r.type === RmaType.SIZE_EXCHANGE,
    ).length;
    const warrantyCount = rmas.filter(
      (r) => r.type === RmaType.WARRANTY_REPAIR,
    ).length;

    let totalPoVnd = 0;
    let hasAnyPoCost = false;
    const activePos = purchaseOrders.filter(
      (po) => normalizeCanonicalPoStatus(po.status) !== 'CANCELLED',
    );
    for (const po of activePos) {
      const cost = computePoTotalVnd(po);
      if (cost !== null) {
        totalPoVnd += cost;
        hasAnyPoCost = true;
      }
    }

    const effectiveShowCost = showCostPrice && !pnlWaterfall?.costDataRedacted;
    const canonicalDiscounts =
      pnlWaterfall !== null
        ? pnlWaterfall.voucherDiscountVnd +
          pnlWaterfall.comboDiscountVnd +
          pnlWaterfall.loyaltyDiscountVnd
        : fallbackDiscountVnd;

    return {
      gmvVnd,
      netRevenueVnd,
      voucherComboDiscountVnd: canonicalDiscounts,
      rmaRefundVnd: pnlWaterfall?.rmaRefundVnd ?? 0,
      grossProfitVnd: effectiveShowCost
        ? pnlWaterfall?.grossProfitVnd
        : undefined,
      grossMarginPct: effectiveShowCost
        ? pnlWaterfall?.grossMarginPct
        : undefined,
      contributionMarginVnd: effectiveShowCost
        ? pnlWaterfall?.contributionMarginVnd
        : undefined,
      contributionMarginPct: effectiveShowCost
        ? pnlWaterfall?.contributionMarginPct
        : undefined,
      aovVnd,
      paidOrderCount,
      totalOrderCount,
      rmaCount,
      rmaRatePct,
      sizeExchangeCount,
      warrantyCount,
      totalPoVnd,
      hasAnyPoCost: effectiveShowCost && hasAnyPoCost,
      activePoCount: activePos.length,
      grnCount: goodsReceipts.length,
      ledgerCount: ledgerServerTotal ?? ledger.length,
    };
  }, [
    goodsReceipts.length,
    ledger.length,
    ledgerServerTotal,
    orders,
    ordersServerTotal,
    pnlWaterfall,
    purchaseOrders,
    rmas,
    rmasServerTotal,
    showCostPrice,
  ]);

  const orderReconciliationBuckets = useMemo(() => {
    const defs: Array<{
      key: OrderReconcileGroupKey;
      label: string;
      statusTag: string;
      description: string;
    }> = [
      {
        key: 'PAID_DELIVERED',
        label: 'Đã thanh toán / Đã giao',
        statusTag: 'PAID / DELIVERED',
        description: 'CONFIRMED · PACKING · SHIPPED · DELIVERED · COMPLETED',
      },
      {
        key: 'AWAITING_PAYMENT',
        label: 'Chờ thanh toán / Giữ tồn 15p',
        statusTag: 'AWAITING_PAYMENT',
        description: 'AWAITING_PAYMENT · PENDING_RESERVATION',
      },
      {
        key: 'CANCELLED_LATE',
        label: 'Đã hủy / Thanh toán trễ cần hoàn',
        statusTag: 'CANCELLED / LATE',
        description:
          'CANCELLED · FAILED_OUT_OF_STOCK · LATE_PAYMENT_NEEDS_REFUND',
      },
    ];

    const grandTotalVnd = Math.max(
      orders.reduce((s, o) => s + o.totalAmountVnd, 0),
      1,
    );

    return defs.map((def) => {
      const matched = orders.filter(
        (o) => classifyOrderBucket(o.status) === def.key,
      );
      const totalVnd = matched.reduce((s, o) => s + o.totalAmountVnd, 0);
      const lateCount = matched.filter(
        (o) => o.status === OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
      ).length;
      return {
        ...def,
        count: matched.length,
        totalVnd,
        lateCount,
        sharePct:
          orders.length > 0 ? Math.round((totalVnd / grandTotalVnd) * 100) : 0,
      };
    });
  }, [orders]);

  const dateStamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  const [csvBusyKey, setCsvBusyKey] = useState<'orders' | 'inventory' | null>(
    null,
  );

  const buildFilterQueryParams = useCallback(() => {
    const params = new URLSearchParams();
    if (filters?.range) params.set('range', filters.range);
    if (filters?.dateFrom) params.set('dateFrom', filters.dateFrom);
    if (filters?.dateTo) params.set('dateTo', filters.dateTo);
    if (filters?.categoryId) params.set('categoryId', filters.categoryId);
    if (filters?.orderChannel) params.set('orderChannel', filters.orderChannel);
    return params;
  }, [filters]);

  const handleExportBiAccounting = async (format: BiExportFormat) => {
    setExportingFormat(format);
    const params = buildFilterQueryParams();
    params.set('scope', BiExportScope.PNL);
    params.set('format', format);
    const res = await adminFetchBlob(
      `/api/v1/admin/bi/export?${params.toString()}`,
      { timeoutMs: 25_000 },
    );
    if (res.ok && res.data) {
      const filename = `tryvibe-bi-pnl-${dateStamp}.${format}`;
      triggerBlobDownload(res.data, filename);
      emitPortalToast({
        kind: 'success',
        title: `XUẤT P&L KẾ TOÁN (${format.toUpperCase()})`,
        message: `Đã tải tệp ${filename} từ nguồn SQL BI đồng nhất.`,
      });
    } else {
      emitPortalToast({
        kind: 'error',
        title: 'XUẤT BÁO CÁO BI THẤT BẠI',
        message:
          res.error?.message ||
          `Không thể xuất P&L (${format.toUpperCase()}) từ /api/v1/admin/bi/export.`,
      });
    }
    setExportingFormat(null);
  };

  const handleExportOrdersCsv = async () => {
    setCsvBusyKey('orders');
    let fullOrders = orders;
    if (canReadOrders) {
      const res = await adminFetch<unknown>(
        buildReportsAdminOrdersUrl(1, 2500),
        { timeoutMs: 20_000 },
      );
      if (res.ok) {
        const parsed = extractList<OrderDTO>(res.data, [
          'items',
          'orders',
          'list',
        ]);
        if (parsed.length > 0) fullOrders = parsed;
      }
    }
    if (filters?.dateFrom || filters?.dateTo || filters?.orderChannel) {
      fullOrders = fullOrders.filter((o) => {
        const ymd = (o.createdAt ?? '').slice(0, 10);
        if (filters.dateFrom && ymd && ymd < filters.dateFrom) return false;
        if (filters.dateTo && ymd && ymd > filters.dateTo) return false;
        if (filters.orderChannel && o.orderChannel && o.orderChannel !== filters.orderChannel) {
          return false;
        }
        return true;
      });
    }
    setCsvBusyKey(null);
    const headers = [
      'Mã đơn hàng',
      'Nhóm đối soát',
      'Trạng thái',
      'Khách hàng',
      'Email',
      'SĐT',
      'Thanh toán',
      'Vận chuyển',
      'Tạm tính (VND)',
      'Giảm giá (VND)',
      'Phí giao (VND)',
      'Tổng thanh toán (VND)',
      'Ngày tạo',
    ];
    const rows = fullOrders.map((o) => [
      o.orderCode,
      classifyOrderBucket(o.status),
      ORDER_STATUS_VI[o.status] ?? o.status,
      o.shippingAddress?.recipientName ?? '',
      o.customerEmail ?? '',
      o.shippingAddress?.phone ?? '',
      o.paymentMethod,
      o.shippingMethod,
      o.subtotalVnd,
      o.voucherDiscountVnd + o.comboDiscountVnd,
      o.shippingFeeVnd,
      o.totalAmountVnd,
      o.createdAt,
    ]);
    downloadUtf8BomCsv(
      `tryvibe-doi-soat-don-hang-${dateStamp}.csv`,
      headers,
      rows,
    );
    emitPortalToast({
      kind: 'success',
      title: 'XUẤT CSV ĐƠN HÀNG',
      message: `Đã xuất ${rows.length} dòng đối soát đơn hàng không cắt cụt (UTF-8 BOM chuẩn Excel tiếng Việt).`,
    });
  };

  const handleExportPoCsv = () => {
    const headers = [
      'Mã PO',
      'Nhà cung cấp',
      'Kho nhận',
      'Nguồn tạo',
      'Trạng thái chuẩn (6 bước)',
      'Tổng SL đặt',
      'Tổng SL đã nhận',
      'Số phiếu GRN',
      'Tổng giá trị (VND)',
      'Ngày hẹn giao',
    ];
    const rows = purchaseOrders.map((po) => {
      const sup = supplierMap.get(po.supplierId);
      const grnInfo = grnCountByPoId.get(po.id);
      const totalVnd = computePoTotalVnd(po);
      return [
        po.poNumber,
        po.supplierName || sup?.name || po.supplierId,
        po.warehouseCode,
        po.createdSource,
        normalizeCanonicalPoStatus(po.status),
        po.totalOrderedQty,
        po.totalReceivedQty,
        grnInfo?.count ?? 0,
        showCostPrice && totalVnd !== null ? totalVnd : 'Ẩn theo RBAC',
        po.confirmedDeliveryDate || po.expectedDeliveryDate,
      ];
    });
    downloadUtf8BomCsv(`tryvibe-po-nhap-hang-${dateStamp}.csv`, headers, rows);
    emitPortalToast({
      kind: 'success',
      title: 'XUẤT CSV ĐƠN MUA HÀNG PO',
      message: `Đã xuất ${rows.length} đơn đặt hàng nhập kho theo 6 trạng thái chuẩn (UTF-8 BOM).`,
    });
  };

  const handleExportInventoryCsv = async () => {
    setCsvBusyKey('inventory');
    let fullLedger = ledger;
    if (canReadInventory) {
      const res = await adminFetch<unknown>(
        buildReportsAdminInventoryLedgerUrl(1, 2500),
        { timeoutMs: 20_000 },
      );
      if (res.ok) {
        const parsed = extractList<InventoryLedgerEntryDto>(res.data, [
          'items',
          'ledger',
          'list',
        ]);
        if (parsed.length > 0) fullLedger = parsed;
      }
    }
    if (filters?.dateFrom || filters?.dateTo) {
      fullLedger = fullLedger.filter((entry) => {
        const ymd = (entry.createdAt ?? '').slice(0, 10);
        if (filters.dateFrom && ymd && ymd < filters.dateFrom) return false;
        if (filters.dateTo && ymd && ymd > filters.dateTo) return false;
        return true;
      });
    }
    setCsvBusyKey(null);
    const headers = [
      'ID sổ cái',
      'Mã kho',
      'SKU ID',
      'Lý do biến động',
      'Delta Available',
      'Delta Reserved',
      'Delta Committed',
      'Số dư Available',
      'Mã tham chiếu',
      'Ghi chú',
      'Thời gian',
    ];
    const rows = fullLedger.map((entry) => [
      entry.id,
      entry.warehouseCode ?? entry.warehouseId,
      entry.skuId,
      LEDGER_REASON_VI[entry.reason] ?? entry.reason,
      entry.deltaAvailable,
      entry.deltaReserved,
      entry.deltaCommitted,
      entry.balanceAvailable,
      entry.referenceId ?? '',
      entry.note ?? '',
      entry.createdAt,
    ]);
    downloadUtf8BomCsv(
      `tryvibe-so-cai-ton-kho-${dateStamp}.csv`,
      headers,
      rows,
    );
    emitPortalToast({
      kind: 'success',
      title: 'XUẤT CSV SỔ CÁI KHO',
      message: `Đã xuất ${rows.length} bút toán sổ cái tồn kho không cắt cụt (UTF-8 BOM chuẩn Excel).`,
    });
  };

  const cardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const secondaryCls = darkMode ? 'text-zinc-300' : 'text-zinc-600';
  const goldTextCls = 'text-[var(--adm-text)]';

  return (
    <div data-testid="reports-reconciliation-tab" className="space-y-6">
      {/* Header, UTF-8 BOM CSV / Excel / PDF Export Toolbar & Canonical 4-Layer SQL P&L Waterfall */}
      <section className={`rounded-xl border p-6 ${cardCls}`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Financial Reconciliation Hub · P&amp;L 4 Tầng SQL &amp; Xuất Báo Cáo Kế Toán
            </p>
            <h2 className="font-editorial mt-1 text-3xl font-normal tracking-tight">
              Tổng Hợp Đối Soát Doanh Thu, PO 6 Bước &amp; Xuất Excel / CSV
            </h2>
            <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
              Trung tâm kết xuất số liệu kế toán (<code>.xlsx</code>,{' '}
              <code>.pdf</code>, <code>.csv UTF-8 BOM</code>) không trùng lặp bảng
              chi tiết với các phân hệ nghiệp vụ — bấm 1 chạm để mở thẳng sổ gốc
              Đơn hàng, Mua hàng PO/GRN hoặc Sổ cái kho.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {lastSyncedAt ? (
              <span className={`font-mono text-[11px] ${mutedCls}`}>
                Cập nhật: {formatDateTime(lastSyncedAt)}
              </span>
            ) : null}
            {onOpenCopilotWithPrompt ? (
              <button
                type="button"
                onClick={() =>
                  onOpenCopilotWithPrompt(
                    `Phân tích đối soát P&L SQL kỳ hiện tại (${financialSummary.paidOrderCount} đơn hợp lệ, GMV ${formatVnd(financialSummary.gmvVnd)}, Doanh thu thuần ${formatVnd(financialSummary.netRevenueVnd)}) và kiểm tra các SKU dưới ngưỡng an toàn để lập nháp PO bổ sung.`,
                  )
                }
                className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2 text-xs font-semibold text-[var(--adm-text)]"
              >
                Hỏi Copilot BI
              </button>
            ) : null}
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadReports(true)}
              className="rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-medium uppercase tracking-[0.14em] text-[var(--adm-surface)] transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {loading ? 'Đang tổng hợp...' : 'Làm mới báo cáo'}
            </button>
          </div>
        </div>

        {errorBanner ? (
          <div
            role="alert"
            className={`mt-4 rounded-2xl border px-4 py-3 text-xs ${
              darkMode
                ? 'border-rose-500/45 bg-rose-950/40 text-rose-200'
                : 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]'
            }`}
          >
            {errorBanner}
          </div>
        ) : null}

        {/* UTF-8 BOM CSV & Canonical BI Accounting Export Toolbar */}
        <div
          className={`mt-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border p-4 ${subCardCls}`}
        >
          <div>
            <p
              className={`font-mono text-[10px] font-semibold uppercase tracking-[0.16em] ${goldTextCls}`}
            >
              TRẠM XUẤT CHỨNG TỪ KẾ TOÁN · UTF-8 BOM EXCEL &amp; P&amp;L SQL
            </p>
            <p className={`mt-0.5 text-xs ${secondaryCls}`}>
              Tải nhanh báo cáo P&amp;L kế toán, đối soát đơn hàng, đơn mua PO và
              sổ cái kho mở chuẩn dấu tiếng Việt trên Excel.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="export-orders-csv"
              disabled={csvBusyKey === 'orders'}
              onClick={() => void handleExportOrdersCsv()}
              className="inline-flex items-center gap-1.5 rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {csvBusyKey === 'orders'
                ? 'Đang xuất CSV Đơn hàng...'
                : `↓ Xuất CSV Đơn hàng (${ordersServerTotal ?? orders.length})`}
            </button>

            <button
              type="button"
              data-testid="export-po-csv"
              onClick={handleExportPoCsv}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-4 py-2 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-surface-subtle)]"
            >
              ↓ Xuất CSV PO ({purchaseOrders.length})
            </button>

            <button
              type="button"
              data-testid="export-inventory-csv"
              disabled={csvBusyKey === 'inventory'}
              onClick={() => void handleExportInventoryCsv()}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-4 py-2 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
            >
              {csvBusyKey === 'inventory'
                ? 'Đang xuất CSV Sổ cái...'
                : `↓ Xuất CSV Sổ cái Kho (${ledgerServerTotal ?? ledger.length})`}
            </button>

            <button
              type="button"
              data-testid="reports-export-bi-xlsx"
              disabled={exportingFormat !== null}
              onClick={() => void handleExportBiAccounting(BiExportFormat.XLSX)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3.5 py-2 text-xs font-semibold transition-colors disabled:opacity-50 ${
                darkMode
                  ? 'border-emerald-400/45 bg-emerald-950/45 text-emerald-300 hover:bg-emerald-900/50'
                  : 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D] hover:bg-[#D1FAE5]'
              }`}
            >
              {exportingFormat === BiExportFormat.XLSX
                ? 'Đang xuất...'
                : '↓ P&L Excel (.xlsx)'}
            </button>

            <button
              type="button"
              data-testid="reports-export-bi-pdf"
              disabled={exportingFormat !== null}
              onClick={() => void handleExportBiAccounting(BiExportFormat.PDF)}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2 text-xs font-semibold text-[#B45309] transition-colors disabled:opacity-50"
            >
              {exportingFormat === BiExportFormat.PDF
                ? 'Đang xuất...'
                : '↓ P&L PDF'}
            </button>
          </div>
        </div>

        {/* 4 Financial & SLA Summary Cards */}
        <div className="mt-5 grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
          <div className={`rounded-2xl border p-4 ${subCardCls}`}>
            <p
              className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}
            >
              Tổng Doanh thu (GMV)
            </p>
            <p
              className={`mt-1.5 font-mono text-2xl font-bold tabular-nums ${goldTextCls}`}
            >
              {formatVnd(financialSummary.gmvVnd)}
            </p>
            <p className={`mt-1.5 text-[11px] ${secondaryCls}`}>
              Thuần:{' '}
              <strong className="font-mono">
                {formatVnd(financialSummary.netRevenueVnd)}
              </strong>{' '}
              · <strong>{financialSummary.paidOrderCount}</strong> /{' '}
              {financialSummary.totalOrderCount} đơn hợp lệ
            </p>
          </div>

          <div className={`rounded-2xl border p-4 ${subCardCls}`}>
            <p
              className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}
            >
              Giá trị Đơn TB (AOV)
            </p>
            <p className="mt-1.5 font-mono text-2xl font-bold tabular-nums">
              {formatVnd(financialSummary.aovVnd)}
            </p>
            <p className={`mt-1.5 text-[11px] ${secondaryCls}`}>
              Bình quân mỗi đơn thanh toán
            </p>
          </div>

          <div className={`rounded-2xl border p-4 ${subCardCls}`}>
            <p
              className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}
            >
              Tỷ lệ Đổi trả &amp; Bảo hành
            </p>
            <p
              className={`mt-1.5 font-mono text-2xl font-bold tabular-nums ${
                financialSummary.rmaRatePct >= 15
                  ? darkMode
                    ? 'text-rose-300'
                    : 'text-[#C81E1E]'
                  : darkMode
                    ? 'text-emerald-300'
                    : 'text-[#15803D]'
              }`}
            >
              {financialSummary.rmaRatePct}%
            </p>
            <p className={`mt-1.5 text-[11px] ${secondaryCls}`}>
              <strong>{financialSummary.rmaCount}</strong> phiếu (
              {financialSummary.sizeExchangeCount} đổi size ·{' '}
              {financialSummary.warrantyCount} BH 365d)
            </p>
          </div>

          <div className={`rounded-2xl border p-4 ${subCardCls}`}>
            <p
              className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}
            >
              Tổng Giá trị Đơn Mua Hàng (PO)
            </p>
            <p className="mt-1.5 font-mono text-2xl font-bold tabular-nums">
              {financialSummary.hasAnyPoCost
                ? formatVnd(financialSummary.totalPoVnd)
                : showCostPrice
                  ? formatVnd(0)
                  : 'Ẩn (RBAC)'}
            </p>
            <p className={`mt-1.5 text-[11px] ${secondaryCls}`}>
              <strong>{financialSummary.activePoCount}</strong> PO hiệu lực ·{' '}
              {financialSummary.grnCount} phiếu GRN
            </p>
          </div>
        </div>

      </section>

      {/* Compact 3-Card Operational Reconciliation Summary with 1-Click Workspace Deep-Links (Zero Duplicate Read-Only Tables) */}
      <div className="grid gap-4 lg:grid-cols-3">
        {/* 1. OMS & RMA Reconciliation Summary Card */}
        <section className={`flex flex-col justify-between rounded-xl border p-5 ${cardCls}`}>
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              1 · Đối soát Đơn hàng &amp; Đổi trả / Bảo hành
            </p>
            <h3 className="font-editorial mt-1 text-2xl">
              Dòng tiền OMS ({financialSummary.totalOrderCount} đơn ·{' '}
              {financialSummary.rmaCount} RMA)
            </h3>
            <div className="mt-3 space-y-2 text-xs">
              {orderReconciliationBuckets.map((b) => (
                <div
                  key={b.key}
                  className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 ${subCardCls}`}
                >
                  <div className="min-w-0">
                    <p className="truncate font-semibold">{b.label}</p>
                    <p className={`font-mono text-[10px] ${mutedCls}`}>
                      {b.count} đơn ({b.sharePct}%)
                      {b.lateCount > 0 ? ` · ⚠ ${b.lateCount} TT trễ` : ''}
                    </p>
                  </div>
                  <span className="shrink-0 whitespace-nowrap font-mono font-semibold tabular-nums">
                    {formatVnd(b.totalVnd)}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap gap-2 border-t border-[var(--adm-border)] pt-3">
            {canReadOrders ? (
              <>
                <button
                  type="button"
                  data-testid="reports-jump-oms-btn"
                  onClick={() => dispatchAdminNavigate({ tab: 'orders' })}
                  className="rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)]"
                >
                  ↗ Mở Đơn Hàng &amp; O2O
                </button>
                <button
                  type="button"
                  data-testid="reports-jump-rma-btn"
                  onClick={() =>
                    dispatchAdminNavigate({ tab: 'orders', focusRma: true })
                  }
                  className="rounded-full border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs font-medium"
                >
                  ↗ Mở Phiếu RMA / BH 365d
                </button>
              </>
            ) : null}
          </div>
        </section>

        {/* 2. Canonical 6-Stage PO & GRN Summary Card */}
        <section className={`flex flex-col justify-between rounded-xl border p-5 ${cardCls}`}>
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              2 · Đối soát Mua hàng PO (6 bước chuẩn) &amp; GRN
            </p>
            <h3 className="font-editorial mt-1 text-2xl">
              Tiến độ Xưởng ({purchaseOrders.length} PO ·{' '}
              {goodsReceipts.length} GRN)
            </h3>
            <div className="mt-3 space-y-1.5 text-xs">
              {CANONICAL_PO_STATUSES.map((st) => {
                const badge = CANONICAL_PO_STATUS_BADGES[st];
                const stat = canonicalPoStageSummary[st];
                return (
                  <div
                    key={st}
                    className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-1.5 ${subCardCls}`}
                  >
                    <span
                      className={`inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] ${badge.cls}`}
                    >
                      {badge.shortLabel}
                    </span>
                    <span className="whitespace-nowrap font-mono text-[11px] font-semibold tabular-nums">
                      {stat.count} PO
                      {showCostPrice && stat.totalVnd > 0
                        ? ` · ${formatVnd(stat.totalVnd)}`
                        : ''}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap gap-2 border-t border-[var(--adm-border)] pt-3">
            {canReadPo ? (
              <>
                <button
                  type="button"
                  data-testid="reports-jump-procurement-btn"
                  onClick={() =>
                    dispatchAdminNavigate({
                      tab: 'procurement',
                      subTab: 'PO_QUICK_GRN',
                    })
                  }
                  className="rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)]"
                >
                  ↗ Mở Mua Hàng &amp; Nhập Kho
                </button>
                <button
                  type="button"
                  data-testid="reports-jump-ap-btn"
                  onClick={() =>
                    dispatchAdminNavigate({
                      tab: 'procurement',
                      action: 'OPEN_AP_VIETQR',
                    })
                  }
                  className="rounded-full border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs font-medium"
                >
                  ↗ Công nợ VietQR
                </button>
              </>
            ) : null}
          </div>
        </section>

        {/* 3. WMS Stock Ledger & Valuations Summary Card */}
        <section className={`flex flex-col justify-between rounded-xl border p-5 ${cardCls}`}>
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              3 · Sổ cái Tồn kho, Chuyển kho 2 bước &amp; Lô FIFO
            </p>
            <h3 className="font-editorial mt-1 text-2xl">
              Bút toán Kho ({financialSummary.ledgerCount} bản ghi)
            </h3>
            <p className={`mt-2 text-xs leading-relaxed ${mutedCls}`}>
              Toàn bộ biến động nhập GRN, xuất bán, kiểm kê hàng loạt và chuyển
              kho 2 bước (<code>IN_TRANSIT</code>) kèm thẻ kho giá trị Moving WAC
              &amp; tuổi lô FIFO được tra cứu trực tiếp tại phân hệ Kho vận.
            </p>
          </div>

          <div className="mt-4 flex flex-wrap gap-2 border-t border-[var(--adm-border)] pt-3">
            {canReadInventory ? (
              <>
                <button
                  type="button"
                  data-testid="reports-jump-wms-btn"
                  onClick={() => dispatchAdminNavigate({ tab: 'inventory' })}
                  className="rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)]"
                >
                  ↗ Mở Tồn Kho &amp; Điều Chuyển
                </button>
                <button
                  type="button"
                  data-testid="reports-jump-fifo-btn"
                  onClick={() =>
                    dispatchAdminNavigate({
                      tab: 'inventory',
                      subTab: 'STOCK_CARD_VALUATIONS',
                    })
                  }
                  className="rounded-full border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs font-medium"
                >
                  ↗ Thẻ kho &amp; Lô FIFO/WAC
                </button>
              </>
            ) : null}
          </div>
        </section>
      </div>
    </div>
  );
}
