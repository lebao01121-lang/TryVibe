'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  WarehouseTransferStatus,
  type StockLevelAdminDto,
  type WarehouseDto,
  type WarehouseTransferOrderDto,
} from '@atelier/contracts';
import { adminFetch, extractList } from '@/lib/api-client';
import { formatDateTimeVi, formatVnd as FORMAT_VND } from '@/lib/admin-format';
import { usePagination } from '@/hooks/usePagination';
import { ShieldLockIcon } from '../../AdminIcons';
import { AdminModalShell } from '../../AdminModalShell';
import { PaginationBar } from '../../PaginationBar';
import { emitPortalToast } from '../../PortalToastBanner';
import { SkuVisualCell } from '../procurement/SkuVisualCell';
import {
  buildPerWarehouseAvailableMap,
  buildProductColorSizeMatrix,
  formatFriendlyWarehouseName,
  formatHumanSkuDisplay,
  getSkuWarehouseAvailableQty,
  type HumanSkuDisplayMeta,
  type MergedCatalogSkuOption,
} from '../procurement/procurement-utils';

export interface TwoStepTransfersPanelProps {
  warehouses: readonly WarehouseDto[];
  stockLevels: readonly (StockLevelAdminDto | MergedCatalogSkuOption)[];
  rawStockLevels?: readonly StockLevelAdminDto[];
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta>;
  transferPrefillDraft?: {
    token: number;
    fromWarehouseCode?: string;
    toWarehouseCode?: string;
    skuId?: string;
    skuCode?: string;
    requestedQty?: number;
  } | null;
  transferSearchExternal?: {
    token: number;
    query: string;
  } | null;
  canWriteInventory: boolean;
  showCostData: boolean;
  onRefreshInventory: () => Promise<void>;
}

type TransferStatusFilterKey =
  | 'ALL'
  | 'ON_THE_WAY'
  | 'WAITING_DISPATCH'
  | 'COMPLETED';

const formatDateTime = (iso: string | null | undefined): string =>
  formatDateTimeVi(iso, { variant: 'shortYear' });

const TRANSFER_STATUS_META: Record<
  WarehouseTransferStatus,
  { label: string; cls: string }
> = {
  [WarehouseTransferStatus.DRAFT]: {
    label: 'Bản nháp · Chờ xuất kho',
    cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
  },
  [WarehouseTransferStatus.APPROVED]: {
    label: 'Đã duyệt · Chờ đóng kiện xuất đi',
    cls: 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8]',
  },
  [WarehouseTransferStatus.IN_TRANSIT]: {
    label: 'Đang trên đường · Chờ Shop bấm nhận',
    cls: 'border-sky-600/45 bg-sky-50 text-sky-900 font-semibold',
  },
  [WarehouseTransferStatus.RECEIVED_PARTIAL]: {
    label: 'Nhận một phần · Còn kiện đang giao',
    cls: 'border-[#B45309]/40 bg-[#FFFBEB] text-[#B45309] font-semibold',
  },
  [WarehouseTransferStatus.COMPLETED]: {
    label: '✓ Đã nhận đủ lên kệ',
    cls: 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D] font-semibold',
  },
  [WarehouseTransferStatus.CANCELLED]: {
    label: 'Đã hủy phiếu',
    cls: 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]',
  },
};

interface TransferLineDraft {
  rowId: string;
  skuId: string;
  skuCode: string;
  requestedQty: number;
}

interface ReceiveLineDraft {
  transferItemId: string;
  skuId: string;
  skuCode: string;
  remainingInTransit: number;
  acceptedQty: number;
  damagedQty: number;
}

interface ShowroomReplenishSuggestion {
  warehouseCode: string;
  friendlyName: string;
  totalNeedyCount: number;
  draftLines: Array<{ skuId: string; skuCode: string; requestedQty: number }>;
}

export function TwoStepTransfersPanel({
  warehouses,
  stockLevels,
  rawStockLevels,
  skuLookupMap,
  transferPrefillDraft,
  transferSearchExternal,
  canWriteInventory,
  showCostData,
  onRefreshInventory,
}: TwoStepTransfersPanelProps) {
  const [transfers, setTransfers] = useState<WarehouseTransferOrderDto[]>([]);
  const [transferSearchQuery, setTransferSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] =
    useState<TransferStatusFilterKey>('ALL');
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  const lineSeqRef = useRef(1);
  const prefillStateRef = useRef<{ token: number; skuResolved: boolean }>({
    token: -1,
    skuResolved: false,
  });
  const lastSearchTokenRef = useRef<number | null>(null);

  // Create form state
  const [showCreate, setShowCreate] = useState(false);
  const [transferSkuSearch, setTransferSkuSearch] = useState('');
  const [fromWh, setFromWh] = useState(warehouses[0]?.code || 'CENTRAL_WH');
  const [toWh, setToWh] = useState(
    warehouses.find((w) => w.code !== (warehouses[0]?.code || 'CENTRAL_WH'))
      ?.code || 'HN_ATELIER',
  );
  const [expectedArrivalDate, setExpectedArrivalDate] = useState(() =>
    new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10),
  );
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<TransferLineDraft[]>([]);

  // Color × Size quick matrix picker state (open by default on manual create)
  const [showMatrixPicker, setShowMatrixPicker] = useState(true);
  const [matrixProductId, setMatrixProductId] = useState('');
  const [matrixQtyBySkuId, setMatrixQtyBySkuId] = useState<
    Record<string, number>
  >({});

  // Receive modal state
  const [receivingOrder, setReceivingOrder] =
    useState<WarehouseTransferOrderDto | null>(null);
  const [receiveLines, setReceiveLines] = useState<ReceiveLineDraft[]>([]);
  const [receiveNote, setReceiveNote] = useState('');

  const nextRowId = () => {
    lineSeqRef.current += 1;
    return `tr-${lineSeqRef.current}`;
  };

  const friendlyWh = useCallback(
    (code: string | null | undefined) =>
      formatFriendlyWarehouseName(code, warehouses),
    [warehouses],
  );

  const uniqueSkus = useMemo(
    () =>
      Array.from(
        new Map(
          stockLevels.map((s) => [s.skuId, s as MergedCatalogSkuOption]),
        ).values(),
      ),
    [stockLevels],
  );

  const renderSkuLabel = useCallback(
    (skuId: string, skuCode?: string | null) =>
      formatHumanSkuDisplay(skuId, skuLookupMap, skuCode),
    [skuLookupMap],
  );

  const effectiveRawStocks = useMemo(
    () =>
      rawStockLevels && rawStockLevels.length > 0
        ? rawStockLevels
        : stockLevels,
    [rawStockLevels, stockLevels],
  );

  const perWhAvailMap = useMemo(
    () => buildPerWarehouseAvailableMap(effectiveRawStocks),
    [effectiveRawStocks],
  );

  const getSourceAvailable = useCallback(
    (skuId: string, skuCode?: string | null) =>
      getSkuWarehouseAvailableQty(perWhAvailMap, fromWh, skuId, skuCode),
    [perWhAvailMap, fromWh],
  );

  // Auto-Suggestion Replenishment Tray: Showrooms at/below threshold while CENTRAL_WH > threshold
  const showroomSuggestions = useMemo<ShowroomReplenishSuggestion[]>(() => {
    const centralBySku = new Map<
      string,
      { availableQty: number; threshold: number; skuCode: string }
    >();
    for (const row of effectiveRawStocks) {
      if (row.warehouseCode?.trim().toUpperCase() === 'CENTRAL_WH') {
        const prev = centralBySku.get(row.skuId);
        const avail = Math.max(0, Number(row.availableQty) || 0);
        if (!prev || avail > prev.availableQty) {
          centralBySku.set(row.skuId, {
            availableQty: avail,
            threshold: row.safetyThreshold ?? 3,
            skuCode: row.skuCode || row.skuId,
          });
        }
      }
    }
    if (centralBySku.size === 0) return [];

    const byShowroom = new Map<
      string,
      Map<
        string,
        {
          skuId: string;
          skuCode: string;
          showroomAvail: number;
          centralAvail: number;
          requestedQty: number;
        }
      >
    >();

    for (const row of effectiveRawStocks) {
      const whCode = row.warehouseCode?.trim() || '';
      if (!whCode || whCode.toUpperCase() === 'CENTRAL_WH') continue;
      const threshold = row.safetyThreshold ?? 3;
      const showroomAvail = Math.max(0, Number(row.availableQty) || 0);
      const central = centralBySku.get(row.skuId);
      if (
        !central ||
        showroomAvail > threshold ||
        central.availableQty <= central.threshold
      ) {
        continue;
      }

      const maxSafeSend = Math.max(
        1,
        central.availableQty - central.threshold,
      );
      const targetNeed = Math.max(1, threshold + 2 - showroomAvail);
      const requestedQty = Math.min(
        central.availableQty,
        Math.min(maxSafeSend, targetNeed),
      );

      let bucket = byShowroom.get(whCode);
      if (!bucket) {
        bucket = new Map();
        byShowroom.set(whCode, bucket);
      }
      if (!bucket.has(row.skuId)) {
        bucket.set(row.skuId, {
          skuId: row.skuId,
          skuCode: row.skuCode || central.skuCode || row.skuId,
          showroomAvail,
          centralAvail: central.availableQty,
          requestedQty,
        });
      }
    }

    return Array.from(byShowroom.entries())
      .map(([warehouseCode, itemsMap]) => {
        const sorted = Array.from(itemsMap.values()).sort(
          (a, b) =>
            a.showroomAvail - b.showroomAvail ||
            b.centralAvail - a.centralAvail,
        );
        return {
          warehouseCode,
          friendlyName: formatFriendlyWarehouseName(warehouseCode, warehouses),
          totalNeedyCount: sorted.length,
          draftLines: sorted.slice(0, 15).map((item) => ({
            skuId: item.skuId,
            skuCode: item.skuCode,
            requestedQty: item.requestedQty,
          })),
        };
      })
      .filter((g) => g.totalNeedyCount > 0)
      .sort((a, b) => b.totalNeedyCount - a.totalNeedyCount);
  }, [effectiveRawStocks, warehouses]);

  const filteredTransferSkus = useMemo(() => {
    const q = transferSkuSearch.trim().toLowerCase();
    if (!q) return uniqueSkus;
    return uniqueSkus.filter((s) => {
      const display = renderSkuLabel(s.skuId, s.skuCode);
      return `${s.skuCode || ''} ${display.fullLabel}`
        .toLowerCase()
        .includes(q);
    });
  }, [uniqueSkus, transferSkuSearch, renderSkuLabel]);

  const matrixView = useMemo(
    () => buildProductColorSizeMatrix(uniqueSkus, matrixProductId),
    [uniqueSkus, matrixProductId],
  );

  const matrixTotalEnteredQty = useMemo(
    () =>
      Object.values(matrixQtyBySkuId).reduce(
        (sum, qty) => sum + (qty > 0 ? qty : 0),
        0,
      ),
    [matrixQtyBySkuId],
  );

  const matrixEnteredSizeCount = useMemo(
    () => Object.values(matrixQtyBySkuId).filter((qty) => qty > 0).length,
    [matrixQtyBySkuId],
  );

  const totalSelectedPieces = useMemo(
    () =>
      lines.reduce(
        (sum, line) => sum + (line.requestedQty > 0 ? line.requestedQty : 0),
        0,
      ),
    [lines],
  );

  const linesPag = usePagination(lines, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50],
    resetDeps: [showCreate],
  });

  const handleQuickFillMatrix = (deltaOrReset: number | 'RESET') => {
    if (deltaOrReset === 'RESET') {
      setMatrixQtyBySkuId({});
      return;
    }
    setMatrixQtyBySkuId((prev) => {
      const next: Record<string, number> = { ...prev };
      for (const cellSku of matrixView.cells.values()) {
        const srcAvl = getSourceAvailable(cellSku.skuId, cellSku.skuCode);
        if (srcAvl <= 0) continue;
        next[cellSku.skuId] = Math.min(
          srcAvl,
          (next[cellSku.skuId] ?? 0) + deltaOrReset,
        );
      }
      return next;
    });
  };

  useEffect(() => {
    if (warehouses.length >= 2 && fromWh === toWh) {
      const distinct = warehouses.find((w) => w.code !== fromWh);
      if (distinct) setToWh(distinct.code);
    }
  }, [warehouses, fromWh, toWh]);

  // Honor incoming cross-tab prefill (including toWarehouseCode) safely across async data hydration
  useEffect(() => {
    if (!transferPrefillDraft) return;
    const isNewToken =
      prefillStateRef.current.token !== transferPrefillDraft.token;
    const wantsSku = Boolean(
      transferPrefillDraft.skuId || transferPrefillDraft.skuCode,
    );

    if (!isNewToken && (!wantsSku || prefillStateRef.current.skuResolved)) {
      return;
    }

    const nextFrom =
      transferPrefillDraft.fromWarehouseCode &&
      (warehouses.length === 0 ||
        warehouses.some(
          (w) => w.code === transferPrefillDraft.fromWarehouseCode,
        ))
        ? transferPrefillDraft.fromWarehouseCode
        : warehouses[0]?.code || 'CENTRAL_WH';

    if (isNewToken) {
      prefillStateRef.current = {
        token: transferPrefillDraft.token,
        skuResolved: !wantsSku,
      };
      setShowCreate(true);
      setFromWh(nextFrom);

      const requestedTo = transferPrefillDraft.toWarehouseCode?.trim();
      if (
        requestedTo &&
        requestedTo !== nextFrom &&
        (warehouses.length === 0 ||
          warehouses.some((w) => w.code === requestedTo))
      ) {
        setToWh(requestedTo);
      } else {
        const distinctDest = warehouses.find((w) => w.code !== nextFrom);
        if (distinctDest) setToWh(distinctDest.code);
      }
    }

    if (wantsSku && !prefillStateRef.current.skuResolved) {
      const matched =
        uniqueSkus.find((s) => s.skuId === transferPrefillDraft.skuId) ??
        uniqueSkus.find(
          (s) =>
            (s.skuCode || '').toUpperCase() ===
            (transferPrefillDraft.skuCode || '').toUpperCase(),
        );
      if (matched) {
        const srcAvail = getSkuWarehouseAvailableQty(
          perWhAvailMap,
          nextFrom,
          matched.skuId,
          matched.skuCode,
        );
        const rawQty = Math.max(1, transferPrefillDraft.requestedQty || 5);
        setLines([
          {
            rowId: nextRowId(),
            skuId: matched.skuId,
            skuCode: matched.skuCode || matched.skuId,
            requestedQty: srcAvail > 0 ? Math.min(rawQty, srcAvail) : rawQty,
          },
        ]);
        prefillStateRef.current.skuResolved = true;
      }
    }
  }, [transferPrefillDraft, warehouses, uniqueSkus, perWhAvailMap]);

  useEffect(() => {
    if (
      !transferSearchExternal ||
      lastSearchTokenRef.current === transferSearchExternal.token
    ) {
      return;
    }
    lastSearchTokenRef.current = transferSearchExternal.token;
    setTransferSearchQuery(transferSearchExternal.query);
  }, [transferSearchExternal]);

  const loadTransfers = useCallback(async () => {
    setLoading(true);
    const res = await adminFetch<unknown>(
      '/api/v1/admin/inventory/transfer-orders',
    );
    if (res.ok) {
      setTransfers(
        extractList<WarehouseTransferOrderDto>(res.data, [
          'items',
          'transferOrders',
          'transfers',
          'list',
        ]),
      );
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadTransfers();
  }, [loadTransfers]);

  const statusChipCounts = useMemo(() => {
    let onTheWay = 0;
    let waitingDispatch = 0;
    let completed = 0;
    for (const tr of transfers) {
      if (
        tr.status === WarehouseTransferStatus.IN_TRANSIT ||
        tr.status === WarehouseTransferStatus.RECEIVED_PARTIAL
      ) {
        onTheWay += 1;
      } else if (
        tr.status === WarehouseTransferStatus.DRAFT ||
        tr.status === WarehouseTransferStatus.APPROVED
      ) {
        waitingDispatch += 1;
      } else if (tr.status === WarehouseTransferStatus.COMPLETED) {
        completed += 1;
      }
    }
    return {
      ALL: transfers.length,
      ON_THE_WAY: onTheWay,
      WAITING_DISPATCH: waitingDispatch,
      COMPLETED: completed,
    };
  }, [transfers]);

  const filteredTransfers = useMemo(() => {
    const q = transferSearchQuery.trim().toLowerCase();
    return transfers.filter((tr) => {
      if (
        statusFilter === 'ON_THE_WAY' &&
        tr.status !== WarehouseTransferStatus.IN_TRANSIT &&
        tr.status !== WarehouseTransferStatus.RECEIVED_PARTIAL
      ) {
        return false;
      }
      if (
        statusFilter === 'WAITING_DISPATCH' &&
        tr.status !== WarehouseTransferStatus.DRAFT &&
        tr.status !== WarehouseTransferStatus.APPROVED
      ) {
        return false;
      }
      if (
        statusFilter === 'COMPLETED' &&
        tr.status !== WarehouseTransferStatus.COMPLETED
      ) {
        return false;
      }
      if (!q) return true;

      const itemLabels = tr.items
        .map(
          (it) =>
            `${it.skuCode || ''} ${renderSkuLabel(it.skuId, it.skuCode).fullLabel}`,
        )
        .join(' ');
      return [
        tr.transferCode,
        tr.fromWarehouseCode,
        tr.toWarehouseCode,
        friendlyWh(tr.fromWarehouseCode),
        friendlyWh(tr.toWarehouseCode),
        TRANSFER_STATUS_META[tr.status]?.label || '',
        itemLabels,
      ]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [transfers, transferSearchQuery, statusFilter, renderSkuLabel, friendlyWh]);

  const transfersPag = usePagination(filteredTransfers, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [filteredTransfers.length, transferSearchQuery, statusFilter],
  });

  const handleApplyAutoReplenish = (suggestion: ShowroomReplenishSuggestion) => {
    setFromWh('CENTRAL_WH');
    setToWh(suggestion.warehouseCode);
    setLines(
      suggestion.draftLines.map((item) => ({
        rowId: nextRowId(),
        skuId: item.skuId,
        skuCode: item.skuCode,
        requestedQty: item.requestedQty,
      })),
    );
    setNote(`Bổ sung hàng thiếu kệ cho ${suggestion.friendlyName}`);
    setShowCreate(true);
    setFeedback({
      kind: 'success',
      message: `Đã điền sẵn ${suggestion.draftLines.length} mẫu cần bù từ ${friendlyWh('CENTRAL_WH')} sang ${suggestion.friendlyName}. Bạn có thể kiểm tra số lượng rồi bấm Xuất kho giao đi ngay.`,
    });
  };

  const handleApplyMatrixToDraft = () => {
    const entries = Object.entries(matrixQtyBySkuId).filter(
      ([, qty]) => Number(qty) > 0,
    );
    if (entries.length === 0) {
      setFeedback({
        kind: 'error',
        message:
          'Vui lòng nhập số lượng (> 0) cho ít nhất 1 ô Màu × Size trước khi thêm vào phiếu.',
      });
      return;
    }

    setLines((prev) => {
      const cleaned = prev.filter((l) => l.skuId && l.requestedQty > 0);
      const bySku = new Map(cleaned.map((l) => [l.skuId, { ...l }]));
      for (const [skuId, rawQty] of entries) {
        const skuObj = uniqueSkus.find((s) => s.skuId === skuId);
        const skuCode = skuObj?.skuCode || skuId;
        const srcAvail = getSourceAvailable(skuId, skuCode);
        const safeQty =
          srcAvail > 0 ? Math.min(srcAvail, Math.max(1, rawQty)) : rawQty;
        const existing = bySku.get(skuId);
        if (existing) {
          existing.requestedQty =
            srcAvail > 0
              ? Math.min(srcAvail, existing.requestedQty + safeQty)
              : existing.requestedQty + safeQty;
        } else {
          bySku.set(skuId, {
            rowId: nextRowId(),
            skuId,
            skuCode,
            requestedQty: safeQty,
          });
        }
      }
      return Array.from(bySku.values());
    });

    const selectedModelName =
      matrixView.products.find(
        (p) => p.productId === matrixView.selectedProductId,
      )?.productName || 'mẫu đã chọn';
    setMatrixQtyBySkuId({});
    setFeedback({
      kind: 'success',
      message: `Đã thêm ${matrixTotalEnteredQty} chiếc (${entries.length} cỡ) của "${selectedModelName}" vào danh sách gửi đi. Bạn có thể chọn tiếp mẫu khác hoặc kiểm tra danh sách bên dưới.`,
    });
  };

  const runApproveAndDispatch = async (
    orderId: string,
    transferCode: string,
    fromCode: string,
    toCode: string,
    createdDraftNotice?: string,
  ) => {
    const routeLabel = `${friendlyWh(fromCode)} → ${friendlyWh(toCode)}`;
    const approveRes = await adminFetch<WarehouseTransferOrderDto>(
      `/api/v1/admin/inventory/transfer-orders/${encodeURIComponent(orderId)}/approve`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (!approveRes.ok) {
      await loadTransfers();
      setFeedback({
        kind: 'error',
        message:
          approveRes.error?.message ||
          createdDraftNotice ||
          `Không thể duyệt phiếu ${transferCode}.`,
      });
      return;
    }

    const dispatchRes = await adminFetch<WarehouseTransferOrderDto>(
      `/api/v1/admin/inventory/transfer-orders/${encodeURIComponent(orderId)}/dispatch`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    await Promise.all([loadTransfers(), onRefreshInventory()]);

    if (dispatchRes.ok) {
      const msg = `Đã xuất kho giao đi phiếu ${transferCode} (${routeLabel}). Hàng hiện đang trên đường tới ${friendlyWh(toCode)}!`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'ĐÃ XUẤT KHO GIAO ĐI',
        message: msg,
      });
    } else {
      setFeedback({
        kind: 'error',
        message:
          dispatchRes.error?.message ||
          `Phiếu ${transferCode} đã duyệt nhưng chưa xuất kho được. Hãy bấm "Xuất kho giao đi" trên thẻ phiếu.`,
      });
    }
  };

  const submitCreateTransfer = async (mode: 'DRAFT_ONLY' | 'DISPATCH_NOW') => {
    if (!canWriteInventory) return;
    if (fromWh === toWh) {
      setFeedback({
        kind: 'error',
        message: 'Kho xuất hàng và Cửa hàng nhận hàng phải khác nhau.',
      });
      return;
    }
    const validLines = lines.filter((l) => l.skuId && l.requestedQty > 0);
    if (validLines.length === 0) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng chọn ít nhất 1 sản phẩm với số lượng lớn hơn 0.',
      });
      return;
    }

    const overStockLine = validLines.find(
      (l) => l.requestedQty > getSourceAvailable(l.skuId, l.skuCode),
    );
    if (overStockLine) {
      const display = renderSkuLabel(
        overStockLine.skuId,
        overStockLine.skuCode,
      );
      const srcAvail = getSourceAvailable(
        overStockLine.skuId,
        overStockLine.skuCode,
      );
      setFeedback({
        kind: 'error',
        message: `Mẫu "${display.productName || display.title}" (${display.colorName ? `${display.colorName} · ` : ''}${display.sizeCode ? `Size ${display.sizeCode}` : overStockLine.skuCode}) chỉ còn ${srcAvail} chiếc tại ${friendlyWh(fromWh)}, không đủ để xuất ${overStockLine.requestedQty} chiếc. Vui lòng giảm số lượng hoặc chọn kho xuất khác.`,
      });
      return;
    }

    setBusyKey(mode === 'DISPATCH_NOW' ? 'create-dispatch' : 'create');
    setFeedback(null);

    const createRes = await adminFetch<WarehouseTransferOrderDto>(
      '/api/v1/admin/inventory/transfer-orders',
      {
        method: 'POST',
        body: JSON.stringify({
          fromWarehouseCode: fromWh,
          toWarehouseCode: toWh,
          expectedArrivalDate: expectedArrivalDate || undefined,
          note: note.trim() || undefined,
          items: validLines.map((l) => ({
            skuId: l.skuId,
            skuCode: l.skuCode || undefined,
            requestedQty: l.requestedQty,
          })),
        }),
      },
    );

    if (!createRes.ok || !createRes.data) {
      setFeedback({
        kind: 'error',
        message:
          createRes.error?.message ||
          'Không thể tạo phiếu điều chuyển kho. Vui lòng kiểm tra lại số lượng tồn.',
      });
      setBusyKey(null);
      return;
    }

    const created = createRes.data;
    const routeLabel = `${friendlyWh(fromWh)} → ${friendlyWh(toWh)}`;
    setShowCreate(false);
    setLines([]);
    setMatrixQtyBySkuId({});
    setNote('');

    if (mode === 'DRAFT_ONLY') {
      const msg = `Đã lưu bản nháp phiếu ${created.transferCode} (${routeLabel}). Khi đóng kiện xong, hãy bấm "Duyệt & Xuất kho giao đi".`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'ĐÃ LƯU BẢN NHÁP ĐIỀU CHUYỂN',
        message: msg,
      });
      await loadTransfers();
      setBusyKey(null);
      return;
    }

    await runApproveAndDispatch(
      created.id,
      created.transferCode,
      fromWh,
      toWh,
      `Đã tạo phiếu nháp ${created.transferCode} nhưng chưa duyệt tự động được. Bạn có thể bấm "Duyệt & Xuất kho giao đi" ngay trên thẻ phiếu bên dưới.`,
    );
    setBusyKey(null);
  };

  const handleCreateFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitCreateTransfer('DISPATCH_NOW');
  };

  const handleApproveAndDispatchDraft = async (
    order: WarehouseTransferOrderDto,
  ) => {
    setBusyKey(`approve-dispatch-${order.id}`);
    setFeedback(null);
    await runApproveAndDispatch(
      order.id,
      order.transferCode,
      order.fromWarehouseCode,
      order.toWarehouseCode,
    );
    setBusyKey(null);
  };

  const handleStep = async (
    order: WarehouseTransferOrderDto,
    action: 'dispatch' | 'cancel',
  ) => {
    setBusyKey(`${action}-${order.id}`);
    setFeedback(null);
    const res = await adminFetch<WarehouseTransferOrderDto>(
      `/api/v1/admin/inventory/transfer-orders/${encodeURIComponent(order.id)}/${action}`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (res.ok) {
      const msg =
        action === 'dispatch'
          ? `Đã xuất kho giao đi phiếu ${order.transferCode} (${friendlyWh(order.fromWarehouseCode)} → ${friendlyWh(order.toWarehouseCode)}). Hàng đã trừ khỏi kho xuất và đang trên đường tới cửa hàng.`
          : `Đã hủy phiếu điều chuyển ${order.transferCode}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title:
          action === 'dispatch' ? 'ĐÃ XUẤT KHO GIAO ĐI' : 'ĐÃ HỦY PHIẾU CHUYỂN',
        message: msg,
      });
      await Promise.all([loadTransfers(), onRefreshInventory()]);
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể thực hiện thao tác cho phiếu ${order.transferCode}.`,
      });
    }
    setBusyKey(null);
  };

  const openReceiveModal = (order: WarehouseTransferOrderDto) => {
    setReceivingOrder(order);
    setReceiveNote('');
    setReceiveLines(
      order.items.map((it) => {
        const rem = Math.max(
          0,
          it.dispatchedQty - it.receivedQty - it.damagedQty,
        );
        return {
          transferItemId: it.id,
          skuId: it.skuId,
          skuCode: it.skuCode || it.skuId,
          remainingInTransit: rem,
          acceptedQty: rem,
          damagedQty: 0,
        };
      }),
    );
  };

  const handleSubmitReceive = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!receivingOrder) return;
    const overflowLine = receiveLines.find(
      (l) => l.acceptedQty + l.damagedQty > l.remainingInTransit,
    );
    if (overflowLine) {
      const display = renderSkuLabel(overflowLine.skuId, overflowLine.skuCode);
      setFeedback({
        kind: 'error',
        message: `Tổng số chiếc nhận tốt và hư hỏng của "${display.productName || display.title}" vượt quá số chiếc đang giao trên đường (${overflowLine.remainingInTransit} chiếc).`,
      });
      return;
    }

    const payloadItems = receiveLines
      .filter((l) => l.acceptedQty > 0 || l.damagedQty > 0)
      .map((l) => ({
        transferItemId: l.transferItemId,
        skuId: l.skuId,
        acceptedQty: Math.max(0, Number(l.acceptedQty) || 0),
        damagedQty: Math.max(0, Number(l.damagedQty) || 0),
      }));

    if (payloadItems.length === 0) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng nhập số chiếc thực nhận cho ít nhất 1 sản phẩm.',
      });
      return;
    }

    setBusyKey(`receive-${receivingOrder.id}`);
    setFeedback(null);
    const res = await adminFetch<WarehouseTransferOrderDto>(
      `/api/v1/admin/inventory/transfer-orders/${encodeURIComponent(receivingOrder.id)}/receive`,
      {
        method: 'POST',
        body: JSON.stringify({
          note: receiveNote.trim() || undefined,
          items: payloadItems,
        }),
      },
    );

    if (res.ok && res.data) {
      const destName = friendlyWh(receivingOrder.toWarehouseCode);
      const statusLabel =
        TRANSFER_STATUS_META[res.data.status]?.label || 'Đã cập nhật';
      const msg = `Đã xác nhận nhận hàng phiếu ${receivingOrder.transferCode} tại ${destName} (${statusLabel}) — số lượng tốt đã cộng ngay lên kệ bán!`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'ĐÃ CỘNG HÀNG LÊN KỆ BÁN',
        message: msg,
      });
      setReceivingOrder(null);
      await Promise.all([loadTransfers(), onRefreshInventory()]);
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Xác nhận nhận hàng cho phiếu ${receivingOrder.transferCode} thất bại.`,
      });
    }
    setBusyKey(null);
  };

  const statusChips: Array<{
    key: TransferStatusFilterKey;
    label: string;
    count: number;
  }> = [
    { key: 'ALL', label: 'Tất cả phiếu', count: statusChipCounts.ALL },
    {
      key: 'ON_THE_WAY',
      label: 'Đang trên đường · Chờ Shop bấm nhận',
      count: statusChipCounts.ON_THE_WAY,
    },
    {
      key: 'WAITING_DISPATCH',
      label: 'Chờ Kho xuất đi',
      count: statusChipCounts.WAITING_DISPATCH,
    },
    {
      key: 'COMPLETED',
      label: '✓ Đã nhận hoàn tất',
      count: statusChipCounts.COMPLETED,
    },
  ];

  return (
    <section
      data-testid="inventory-two-step-transfers-panel"
      className="space-y-5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5 text-xs"
    >
      {/* Header & 2-Step Beginner Guide */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-3xl space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-editorial text-2xl text-[var(--adm-text)] sm:text-3xl">
              Điều Chuyển Hàng Giữa Kho Tổng &amp; Cửa Hàng
            </h3>
            <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-[var(--adm-text)]">
              {filteredTransfers.length} phiếu
            </span>
          </div>
          <p className="leading-relaxed text-[var(--adm-text-muted)]">
            <strong className="text-[var(--adm-text)]">Bước 1:</strong> Kho xuất
            đóng kiện &amp; bấm <strong>Xuất kho giao đi</strong> (hàng chuyển
            sang <em>Đang trên đường</em>).{' '}
            <strong className="text-[var(--adm-text)]">Bước 2:</strong> Cửa hàng
            nhận kiện đếm đủ &amp; bấm <strong>Xác nhận đã nhận hàng</strong> để
            cộng lên kệ bán.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            value={transferSearchQuery}
            onChange={(e) => setTransferSearchQuery(e.target.value)}
            placeholder="Tìm mã phiếu WTO-*, tên áo quần, cửa hàng..."
            className="w-64 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2 text-xs text-[var(--adm-text)]"
          />
          {canWriteInventory ? (
            <button
              type="button"
              data-testid="btn-create-2step-transfer"
              onClick={() =>
                setShowCreate((prev) => {
                  const nextOpen = !prev;
                  if (nextOpen) {
                    setShowMatrixPicker(true);
                  }
                  return nextOpen;
                })
              }
              className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)]"
            >
              {showCreate ? 'Đóng phiếu mới' : '+ Lập phiếu chuyển hàng'}
            </button>
          ) : null}
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadTransfers()}
            className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-3.5 py-2 text-xs text-[var(--adm-text)]"
          >
            {loading ? 'Đang tải...' : 'Làm mới'}
          </button>
        </div>
      </div>

      {/* Auto-Suggestion Replenishment Tray */}
      {showroomSuggestions.length > 0 ? (
        <div
          data-testid="transfer-auto-replenish-tray"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-[var(--adm-text)]"
        >
          <div className="space-y-0.5">
            <p className="font-semibold text-[var(--adm-text)]">
              Gợi ý điều chuyển tự động hôm nay (Kho Tổng đang có sẵn hàng)
            </p>
            <p className="text-[11px] text-[var(--adm-text-muted)]">
              {showroomSuggestions
                .map(
                  (s) =>
                    `${s.friendlyName} đang thiếu ${s.totalNeedyCount} mẫu`,
                )
                .join(' · ')}
            </p>
          </div>
          {canWriteInventory ? (
            <div className="flex flex-wrap items-center gap-2">
              {showroomSuggestions.map((s) => (
                <button
                  key={s.warehouseCode}
                  type="button"
                  data-testid={`btn-auto-replenish-${s.warehouseCode}`}
                  onClick={() => handleApplyAutoReplenish(s)}
                  className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)] hover:opacity-90"
                >
                  Lập nhanh phiếu bù {s.friendlyName} ({s.totalNeedyCount} mẫu)
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {!showCostData ? (
        <div
          role="note"
          className="flex items-center gap-2.5 rounded-2xl border border-[var(--adm-border-strong)] bg-[#FFFBEB] px-4 py-2.5 text-[#B45309]"
        >
          <ShieldLockIcon size={16} className="shrink-0" />
          <span>
            Tài khoản hiện tại chỉ theo dõi số lượng hàng chuyển giữa các nơi
            (ẩn thông tin giá vốn nội bộ).
          </span>
        </div>
      ) : null}

      {feedback ? (
        <div
          role="status"
          className={`rounded-2xl border px-4 py-3 ${
            feedback.kind === 'success'
              ? 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]'
              : 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]'
          }`}
        >
          {feedback.message}
        </div>
      ) : null}

      {/* Create Transfer Slide-Over Drawer */}
      <AdminModalShell
        open={Boolean(showCreate && canWriteInventory)}
        layout="drawer"
        ariaLabel="Lập phiếu điều chuyển hàng mới"
        maxWidthClassName="max-w-4xl"
        eyebrow=""
        title="Lập phiếu điều chuyển hàng mới"
        onClose={() => setShowCreate(false)}
      >
        <form
          onSubmit={handleCreateFormSubmit}
          data-testid="two-step-transfer-create-form"
          className="space-y-4 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] pb-3">
            <div>
              <h4 className="text-sm font-semibold text-[var(--adm-text)]">
                Lập phiếu điều chuyển hàng mới
              </h4>
              <p className="text-[11px] text-[var(--adm-text-muted)]">
                Tuyến chuyển:{' '}
                <strong className="text-[var(--adm-text)]">
                  {friendlyWh(fromWh)} → {friendlyWh(toWh)}
                </strong>
              </p>
            </div>
            <button
              type="button"
              data-testid="btn-toggle-transfer-matrix"
              onClick={() => setShowMatrixPicker((prev) => !prev)}
              className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-1.5 text-[11px] font-medium text-[var(--adm-text)]"
            >
              {showMatrixPicker
                ? 'Ẩn bảng chọn Màu × Size'
                : '⊞ Chọn nhanh nhiều Màu × Size theo mẫu áo/quần'}
            </button>
          </div>

          <div className="grid gap-3 md:grid-cols-3">
            <label className="block">
              <span className="text-[11px] font-medium text-[var(--adm-text-muted)]">
                1. Kho xuất hàng (Nơi gửi đi)
              </span>
              <select
                value={fromWh}
                onChange={(e) => setFromWh(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs font-medium text-[var(--adm-text)]"
              >
                {warehouses.map((w) => (
                  <option key={w.code} value={w.code}>
                    {friendlyWh(w.code)}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-[11px] font-medium text-[var(--adm-text-muted)]">
                2. Cửa hàng / Kho nhận hàng (Nơi nhận)
              </span>
              <select
                value={toWh}
                onChange={(e) => setToWh(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs font-medium text-[var(--adm-text)]"
              >
                {warehouses.map((w) => (
                  <option key={w.code} value={w.code}>
                    {friendlyWh(w.code)}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-[11px] font-medium text-[var(--adm-text-muted)]">
                3. Ngày dự kiến hàng tới nơi
              </span>
              <input
                type="date"
                value={expectedArrivalDate}
                onChange={(e) => setExpectedArrivalDate(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs tabular-nums text-[var(--adm-text)]"
              />
            </label>
          </div>

          {/* Toggleable Color × Size Quick Picker */}
          {showMatrixPicker ? (
            <div
              data-testid="transfer-color-size-matrix"
              className="space-y-3 rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-4"
            >
              <div>
                <p className="font-semibold text-[var(--adm-text)]">
                  Chọn nhanh nhiều Màu × Size theo mẫu áo/quần
                </p>
                <p className="text-[11px] text-[var(--adm-text-muted)]">
                  Hiển thị tồn thực tế đang có tại{' '}
                  <strong>{friendlyWh(fromWh)}</strong> để nhập nhanh các cỡ
                  cần gửi đi.
                </p>
              </div>

              <label className="block text-[11px] text-[var(--adm-text-muted)]">
                Chọn mẫu thiết kế ({matrixView.products.length} mẫu)
                <select
                  value={matrixView.selectedProductId}
                  onChange={(e) => {
                    setMatrixProductId(e.target.value);
                    setMatrixQtyBySkuId({});
                  }}
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs text-[var(--adm-text)]"
                >
                  {matrixView.products.map((prod) => (
                    <option key={prod.productId} value={prod.productId}>
                      {prod.productName} ({prod.skuCount} cỡ/màu)
                    </option>
                  ))}
                </select>
              </label>

              {matrixView.colors.length > 0 && matrixView.sizes.length > 0 ? (
                <div className="overflow-x-auto w-full rounded-xl border border-[var(--adm-border)]">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px] uppercase text-[var(--adm-text-muted)]">
                      <tr>
                        <th className="whitespace-nowrap px-3 py-2">
                          Màu sắc \ Kích cỡ
                        </th>
                        {matrixView.sizes.map((sz) => (
                          <th
                            key={sz}
                            className="whitespace-nowrap px-3 py-2 text-center font-mono"
                          >
                            Size {sz}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--adm-border)]">
                      {matrixView.colors.map((color) => (
                        <tr key={color}>
                          <td className="whitespace-nowrap px-3 py-2 font-medium text-[var(--adm-text)]">
                            {color}
                          </td>
                          {matrixView.sizes.map((sz) => {
                            const cellSku = matrixView.cells.get(
                              `${color}:::${sz}`,
                            );
                            if (!cellSku) {
                              return (
                                <td
                                  key={sz}
                                  className="whitespace-nowrap px-3 py-2 text-center text-[var(--adm-text-muted)]"
                                >
                                  —
                                </td>
                              );
                            }
                            const srcAvl = getSourceAvailable(
                              cellSku.skuId,
                              cellSku.skuCode,
                            );
                            const val = matrixQtyBySkuId[cellSku.skuId] ?? 0;
                            return (
                              <td
                                key={sz}
                                className="whitespace-nowrap px-2.5 py-2 text-center"
                              >
                                <div className="flex flex-col items-center gap-1">
                                  <input
                                    type="number"
                                    min={0}
                                    max={srcAvl}
                                    disabled={srcAvl <= 0}
                                    value={val || ''}
                                    placeholder="0"
                                    onChange={(e) => {
                                      const entered = Math.max(
                                        0,
                                        Number(e.target.value) || 0,
                                      );
                                      setMatrixQtyBySkuId((prev) => ({
                                        ...prev,
                                        [cellSku.skuId]: Math.min(
                                          srcAvl,
                                          entered,
                                        ),
                                      }));
                                    }}
                                    className="w-16 rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-1 text-center font-mono text-xs tabular-nums text-[var(--adm-text)] disabled:opacity-40"
                                  />
                                  <span
                                    className={`text-[10px] tabular-nums ${
                                      srcAvl > 0
                                        ? 'text-[var(--adm-text-muted)]'
                                        : 'text-[#C81E1E]'
                                    }`}
                                  >
                                    Tồn: {srcAvl}
                                  </span>
                                </div>
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}

              {/* Below-Matrix Quick-Fill Pills + Live Count + Prominent Add CTA */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3.5 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleQuickFillMatrix(2)}
                      className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--adm-text)] hover:border-[var(--adm-text)]"
                    >
                      +2 mỗi size
                    </button>
                    <button
                      type="button"
                      onClick={() => handleQuickFillMatrix(5)}
                      className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--adm-text)] hover:border-[var(--adm-text)]"
                    >
                      +5 mỗi size
                    </button>
                    <button
                      type="button"
                      onClick={() => handleQuickFillMatrix('RESET')}
                      className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 text-[11px] text-[var(--adm-text-muted)] hover:border-[var(--adm-text)] hover:text-[var(--adm-text)]"
                    >
                      Đặt lại 0
                    </button>
                  </div>
                  <span className="whitespace-nowrap text-[11px] tabular-nums text-[var(--adm-text-muted)]">
                    Đang nhập mẫu này:{' '}
                    <strong className="text-[var(--adm-text)]">
                      {matrixEnteredSizeCount} cỡ · {matrixTotalEnteredQty} chiếc
                    </strong>
                  </span>
                </div>

                <button
                  type="button"
                  data-testid="apply-transfer-color-size-matrix-btn"
                  onClick={handleApplyMatrixToDraft}
                  className={`whitespace-nowrap rounded-full px-4 py-2 text-xs font-semibold transition ${
                    matrixTotalEnteredQty > 0
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] hover:opacity-90'
                      : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)]'
                  }`}
                >
                  + Thêm vào danh sách chuyển ({matrixTotalEnteredQty} chiếc)
                </button>
              </div>
            </div>
          ) : null}

          {/* Draft Lines with SkuVisualCell, Empty-Start Prompt, Unlocked Delete & PaginationBar */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-semibold tabular-nums text-[var(--adm-text)]">
                Danh sách mẫu gửi đi ({lines.length} dòng · {totalSelectedPieces}{' '}
                chiếc) · Xuất từ {friendlyWh(fromWh)}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {lines.length > 0 ? (
                  <button
                    type="button"
                    data-testid="btn-clear-all-transfer-lines"
                    onClick={() => setLines([])}
                    className="whitespace-nowrap rounded-full border border-[#C81E1E]/35 px-3 py-1 text-[11px] font-medium text-[#C81E1E] hover:bg-[#FEF2F2]"
                  >
                    Xóa tất cả chọn lại
                  </button>
                ) : null}
                <input
                  type="search"
                  data-testid="transfer-sku-search-input"
                  value={transferSkuSearch}
                  onChange={(e) => setTransferSkuSearch(e.target.value)}
                  placeholder="Lọc nhanh tên áo quần, màu, size..."
                  className="w-56 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-xs text-[var(--adm-text)]"
                />
                <button
                  type="button"
                  onClick={() => {
                    const nextSku =
                      filteredTransferSkus.find(
                        (s) => getSourceAvailable(s.skuId, s.skuCode) > 0,
                      ) ??
                      filteredTransferSkus[0] ??
                      uniqueSkus[0];
                    const srcAvl = nextSku
                      ? getSourceAvailable(nextSku.skuId, nextSku.skuCode)
                      : 0;
                    setLines((prev) => [
                      ...prev,
                      {
                        rowId: nextRowId(),
                        skuId: nextSku?.skuId ?? '',
                        skuCode: nextSku?.skuCode ?? '',
                        requestedQty: srcAvl > 0 ? Math.min(2, srcAvl) : 1,
                      },
                    ]);
                  }}
                  className="whitespace-nowrap rounded-full border border-[var(--adm-text)] bg-[var(--adm-surface)] px-3 py-1 text-[11px] font-medium text-[var(--adm-text)]"
                >
                  + Thêm dòng lẻ
                </button>
              </div>
            </div>

            {lines.length === 0 ? (
              <div
                data-testid="transfer-lines-empty-state"
                className="rounded-2xl border border-dashed border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-6 text-center text-xs text-[var(--adm-text-muted)]"
              >
                Chưa có sản phẩm nào trong danh sách gửi đi. Hãy nhập số lượng ở
                bảng <strong className="text-[var(--adm-text)]">Màu sắc \ Kích cỡ</strong>{' '}
                phía trên rồi bấm{' '}
                <strong className="text-[var(--adm-text)]">
                  + Thêm vào danh sách chuyển
                </strong>
                , hoặc bấm <strong className="text-[var(--adm-text)]">+ Thêm dòng lẻ</strong>.
              </div>
            ) : (
              <>
                {linesPag.paginatedItems.map((line) => {
                  const selectedSkuObj = uniqueSkus.find(
                    (s) => s.skuId === line.skuId,
                  );
                  const lineOptions =
                    selectedSkuObj &&
                    !filteredTransferSkus.some(
                      (s) => s.skuId === selectedSkuObj.skuId,
                    )
                      ? [selectedSkuObj, ...filteredTransferSkus]
                      : filteredTransferSkus;
                  const srcAvail = getSourceAvailable(line.skuId, line.skuCode);
                  const isOverStock = line.requestedQty > srcAvail;

                  return (
                    <div
                      key={line.rowId}
                      className={`space-y-2 rounded-xl border bg-[var(--adm-surface)] p-3 ${
                        isOverStock
                          ? 'border-[#C81E1E]/60'
                          : 'border-[var(--adm-border)]'
                      }`}
                    >
                      <div className="grid items-center gap-3 md:grid-cols-[1.2fr_1.3fr_140px_auto]">
                        <SkuVisualCell
                          skuId={line.skuId}
                          skuCode={line.skuCode}
                          skuLookupMap={skuLookupMap}
                          compact
                          subtitleExtra={
                            <span
                              className={`whitespace-nowrap rounded-full px-2 py-0.5 font-semibold tabular-nums ${
                                isOverStock || srcAvail === 0
                                  ? 'bg-[#FEF2F2] text-[#C81E1E]'
                                  : 'bg-[#ECFDF5] text-[#15803D]'
                              }`}
                            >
                              Tồn kho xuất: {srcAvail} chiếc
                            </span>
                          }
                        />

                        <select
                          aria-label="Chọn sản phẩm điều chuyển"
                          value={line.skuId}
                          onChange={(e) => {
                            const found = uniqueSkus.find(
                              (s) => s.skuId === e.target.value,
                            );
                            const nextCode = found?.skuCode || e.target.value;
                            const nextAvl = getSourceAvailable(
                              e.target.value,
                              nextCode,
                            );
                            setLines((prev) =>
                              prev.map((x) =>
                                x.rowId === line.rowId
                                  ? {
                                      ...x,
                                      skuId: e.target.value,
                                      skuCode: nextCode,
                                      requestedQty:
                                        nextAvl > 0
                                          ? Math.min(x.requestedQty, nextAvl)
                                          : x.requestedQty,
                                    }
                                  : x,
                              ),
                            );
                          }}
                          className="w-full rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-1.5 text-xs text-[var(--adm-text)]"
                        >
                          {lineOptions.map((s) => {
                            const display = renderSkuLabel(s.skuId, s.skuCode);
                            const optAvl = getSourceAvailable(
                              s.skuId,
                              s.skuCode,
                            );
                            return (
                              <option key={s.skuId} value={s.skuId}>
                                {display.fullLabel} — Tồn xuất: {optAvl} chiếc
                              </option>
                            );
                          })}
                        </select>

                        <label className="flex items-center gap-1.5">
                          <span className="whitespace-nowrap text-[11px] text-[var(--adm-text-muted)]">
                            SL gửi:
                          </span>
                          <input
                            type="number"
                            min={1}
                            value={line.requestedQty}
                            onChange={(e) =>
                              setLines((prev) =>
                                prev.map((x) =>
                                  x.rowId === line.rowId
                                    ? {
                                        ...x,
                                        requestedQty: Math.max(
                                          0,
                                          Number(e.target.value) || 0,
                                        ),
                                      }
                                    : x,
                                ),
                              )
                            }
                            className="w-full rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-1.5 font-mono text-xs font-semibold tabular-nums text-[var(--adm-text)]"
                          />
                        </label>

                        <button
                          type="button"
                          aria-label="Xóa dòng sản phẩm"
                          onClick={() =>
                            setLines((prev) =>
                              prev.filter((x) => x.rowId !== line.rowId),
                            )
                          }
                          className="shrink-0 whitespace-nowrap rounded-lg border border-[#C81E1E]/35 px-2.5 py-1.5 text-[11px] font-medium text-[#C81E1E] hover:bg-[#FEF2F2]"
                        >
                          Xóa
                        </button>
                      </div>

                      {isOverStock ? (
                        <p className="text-[11px] font-medium text-[#C81E1E]">
                          Số lượng gửi ({line.requestedQty} chiếc) vượt quá tồn
                          kho xuất tại {friendlyWh(fromWh)} ({srcAvail} chiếc).
                          Vui lòng giảm về tối đa {srcAvail} chiếc.
                        </p>
                      ) : null}
                    </div>
                  );
                })}

                <div className="overflow-hidden rounded-xl border border-[var(--adm-border)]">
                  <PaginationBar
                    page={linesPag.page}
                    pageSize={linesPag.pageSize}
                    totalItems={linesPag.totalItems}
                    onPageChange={linesPag.setPage}
                    onPageSizeChange={linesPag.setPageSize}
                    pageSizeOptions={linesPag.pageSizeOptions}
                    itemLabel="dòng điều chuyển"
                    compact
                  />
                </div>
              </>
            )}
          </div>

          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Ghi chú chuyến hàng (VD: Gửi xe tải ca sáng, thùng số 2)..."
            className="w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-[var(--adm-text)]"
          />

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-[var(--adm-text-muted)]"
            >
              Đóng
            </button>
            <button
              type="button"
              data-testid="btn-save-draft-transfer"
              disabled={busyKey !== null || fromWh === toWh}
              onClick={() => void submitCreateTransfer('DRAFT_ONLY')}
              className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-4 py-2 font-medium text-[var(--adm-text)] disabled:opacity-50"
            >
              {busyKey === 'create' ? 'Đang lưu nháp...' : 'Lưu bản nháp'}
            </button>
            <button
              type="submit"
              data-testid="btn-create-and-dispatch-transfer"
              disabled={busyKey !== null || fromWh === toWh}
              className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-5 py-2 font-semibold text-[var(--adm-surface)] disabled:opacity-50"
            >
              {busyKey === 'create-dispatch'
                ? 'Đang đóng kiện & xuất kho...'
                : 'Tạo & Xuất kho giao đi ngay'}
            </button>
          </div>
        </form>
      </AdminModalShell>

      {/* Status Filter Chips */}
      <div
        role="tablist"
        aria-label="Lọc phiếu điều chuyển theo tiến độ"
        className="flex flex-wrap items-center gap-2"
      >
        {statusChips.map((chip) => {
          const active = statusFilter === chip.key;
          return (
            <button
              key={chip.key}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`transfer-status-chip-${chip.key}`}
              onClick={() => setStatusFilter(chip.key)}
              className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3.5 py-1.5 text-xs transition ${
                active
                  ? 'border-[var(--adm-text)] bg-[var(--adm-text)] font-semibold text-[var(--adm-surface)]'
                  : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:bg-[var(--adm-surface)]'
              }`}
            >
              <span>{chip.label}</span>
              <span
                className={`rounded-full px-1.5 py-0.2 font-mono text-[10.5px] tabular-nums ${
                  active
                    ? 'bg-white/20 text-[var(--adm-surface)]'
                    : 'bg-[var(--adm-surface)] text-[var(--adm-text-muted)]'
                }`}
              >
                {chip.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Transfer Orders List (Visual 3-Column Route Cards) */}
      <div className="space-y-3.5">
        {filteredTransfers.length === 0 ? (
          <p className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-8 text-center text-[var(--adm-text-muted)]">
            {loading
              ? 'Đang tải danh sách phiếu điều chuyển kho...'
              : 'Chưa có phiếu điều chuyển nào khớp với bộ lọc hiện tại.'}
          </p>
        ) : (
          transfersPag.paginatedItems.map((tr) => {
            const meta = TRANSFER_STATUS_META[tr.status];
            const fromFriendly = friendlyWh(tr.fromWarehouseCode);
            const toFriendly = friendlyWh(tr.toWarehouseCode);
            const totalRequested = tr.items.reduce(
              (sum, it) => sum + it.requestedQty,
              0,
            );
            const totalDispatched = tr.items.reduce(
              (sum, it) => sum + it.dispatchedQty,
              0,
            );
            const totalReceived = tr.items.reduce(
              (sum, it) => sum + it.receivedQty,
              0,
            );
            const totalDamaged = tr.items.reduce(
              (sum, it) => sum + it.damagedQty,
              0,
            );
            const remainingOnRoad = Math.max(
              0,
              totalDispatched - totalReceived - totalDamaged,
            );
            const isOnTheWay =
              tr.status === WarehouseTransferStatus.IN_TRANSIT ||
              tr.status === WarehouseTransferStatus.RECEIVED_PARTIAL;
            const isWaitingDispatch =
              tr.status === WarehouseTransferStatus.DRAFT ||
              tr.status === WarehouseTransferStatus.APPROVED;
            const isDone = tr.status === WarehouseTransferStatus.COMPLETED;

            return (
              <article
                key={tr.id}
                className="space-y-3.5 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4"
              >
                {/* Card Top Bar */}
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="font-mono text-sm text-[var(--adm-text)]">
                        {tr.transferCode}
                      </strong>
                      <span
                        className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] ${meta.cls}`}
                      >
                        {meta.label}
                      </span>
                      <span className="whitespace-nowrap rounded-full bg-[var(--adm-surface)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--adm-text)]">
                        {fromFriendly} → {toFriendly}
                      </span>
                    </div>
                    <p className="text-[11px] tabular-nums text-[var(--adm-text-muted)]">
                      Lập lúc: {formatDateTime(tr.createdAt)}
                      {tr.expectedArrivalDate
                        ? ` · Dự kiến tới nơi: ${tr.expectedArrivalDate}`
                        : ''}
                      {showCostData && typeof tr.totalValueVnd === 'number'
                        ? ` · Tổng giá vốn lô chuyển: ${FORMAT_VND(tr.totalValueVnd)}`
                        : ''}
                    </p>
                    {tr.note ? (
                      <p className="text-[11px] text-[var(--adm-text-muted)]">
                        Ghi chú: {tr.note}
                      </p>
                    ) : null}
                  </div>

                  {/* Single Unmistakable Primary Action (+ Cancel when pre-dispatch) */}
                  {canWriteInventory ? (
                    <div className="flex flex-wrap items-center gap-2">
                      {tr.status === WarehouseTransferStatus.DRAFT ? (
                        <button
                          type="button"
                          data-testid={`btn-approve-dispatch-transfer-${tr.id}`}
                          disabled={busyKey !== null}
                          onClick={() =>
                            void handleApproveAndDispatchDraft(tr)
                          }
                          className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] disabled:opacity-50"
                        >
                          {busyKey === `approve-dispatch-${tr.id}`
                            ? 'Đang xuất kho...'
                            : 'Duyệt & Xuất kho giao đi'}
                        </button>
                      ) : null}
                      {tr.status === WarehouseTransferStatus.APPROVED ? (
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void handleStep(tr, 'dispatch')}
                          className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] disabled:opacity-50"
                        >
                          {busyKey === `dispatch-${tr.id}`
                            ? 'Đang xuất kho...'
                            : 'Xuất kho giao đi'}
                        </button>
                      ) : null}
                      {isOnTheWay ? (
                        <button
                          type="button"
                          data-testid={`btn-receive-transfer-${tr.id}`}
                          onClick={() => openReceiveModal(tr)}
                          className="whitespace-nowrap rounded-full bg-[#15803D] px-4 py-1.5 text-xs font-semibold text-white hover:opacity-95"
                        >
                          ✓ Cửa hàng bấm xác nhận đã nhận đủ
                        </button>
                      ) : null}
                      {isWaitingDispatch ? (
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void handleStep(tr, 'cancel')}
                          className="whitespace-nowrap rounded-full border border-[#C81E1E]/35 bg-[var(--adm-surface)] px-3 py-1.5 text-[11px] text-[#C81E1E] disabled:opacity-50"
                        >
                          Hủy phiếu
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {/* Visual 3-Column Route Journey */}
                <div className="grid gap-2.5 md:grid-cols-3">
                  <div
                    className={`rounded-xl border p-3 ${
                      isWaitingDispatch
                        ? 'border-[var(--adm-text)] bg-[var(--adm-surface)]'
                        : 'border-[var(--adm-border)] bg-[var(--adm-surface)]'
                    }`}
                  >
                    <p className="text-[10.5px] font-semibold text-[var(--adm-text-muted)]">
                      1. Kho xuất hàng
                    </p>
                    <p className="mt-0.5 font-semibold text-[var(--adm-text)]">
                      {fromFriendly}
                    </p>
                    <p className="mt-1 font-mono text-[11px] tabular-nums text-[var(--adm-text-muted)]">
                      {totalDispatched > 0
                        ? `✓ Đã đóng kiện xuất: ${totalDispatched} chiếc`
                        : `Chờ đóng kiện: ${totalRequested} chiếc`}
                    </p>
                  </div>

                  <div
                    className={`rounded-xl border p-3 ${
                      isOnTheWay
                        ? 'border-sky-600/50 bg-sky-50/70'
                        : 'border-[var(--adm-border)] bg-[var(--adm-surface)]'
                    }`}
                  >
                    <p className="text-[10.5px] font-semibold text-[var(--adm-text-muted)]">
                      2. Đang vận chuyển
                    </p>
                    <p className="mt-0.5 font-semibold text-[var(--adm-text)]">
                      {isOnTheWay
                        ? `Đang trên đường (${remainingOnRoad} chiếc)`
                        : isDone
                          ? '✓ Đã giao xong chuyến hàng'
                          : tr.status === WarehouseTransferStatus.CANCELLED
                            ? 'Đã hủy chuyến'
                            : 'Chờ kho xuất bàn giao xe'}
                    </p>
                    <p className="mt-1 text-[11px] tabular-nums text-[var(--adm-text-muted)]">
                      {tr.expectedArrivalDate
                        ? `Dự kiến tới: ${tr.expectedArrivalDate}`
                        : `Tổng phiếu: ${totalRequested} chiếc`}
                    </p>
                  </div>

                  <div
                    className={`rounded-xl border p-3 ${
                      isDone
                        ? 'border-[#15803D]/45 bg-[#ECFDF5]/65'
                        : isOnTheWay
                          ? 'border-[#15803D]/40 bg-[var(--adm-surface)]'
                          : 'border-[var(--adm-border)] bg-[var(--adm-surface)]'
                    }`}
                  >
                    <p className="text-[10.5px] font-semibold text-[var(--adm-text-muted)]">
                      3. Cửa hàng nhận hàng
                    </p>
                    <p className="mt-0.5 font-semibold text-[var(--adm-text)]">
                      {toFriendly}
                    </p>
                    <p className="mt-1 font-mono text-[11px] tabular-nums text-[#15803D]">
                      Đã cộng lên kệ: {totalReceived} chiếc
                      {totalDamaged > 0 ? (
                        <span className="text-[#C81E1E]">
                          {' '}
                          · Hỏng khi giao: {totalDamaged}
                        </span>
                      ) : null}
                    </p>
                  </div>
                </div>

                {/* Items Table with SkuVisualCell */}
                {tr.items.length > 0 ? (
                  <div className="overflow-x-auto w-full rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)]">
                    <table className="w-full text-left text-[11px]">
                      <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px] uppercase text-[var(--adm-text-muted)]">
                        <tr>
                          <th className="whitespace-nowrap px-3 py-2">
                            Sản phẩm · Màu · Size
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-right">
                            SL yêu cầu
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-right">
                            Kho đã xuất
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-right">
                            Shop nhận tốt
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-right">
                            Hư hỏng khi giao
                          </th>
                          {showCostData ? (
                            <th className="whitespace-nowrap px-3 py-2 text-right">
                              Giá vốn bình quân
                            </th>
                          ) : null}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--adm-border)]">
                        {tr.items.map((it) => (
                          <tr key={it.id}>
                            <td className="px-3 py-2">
                              <SkuVisualCell
                                skuId={it.skuId}
                                skuCode={it.skuCode}
                                skuLookupMap={skuLookupMap}
                                compact
                              />
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums">
                              {it.requestedQty}
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums text-sky-900">
                              {it.dispatchedQty}
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-2 text-right font-mono font-semibold tabular-nums text-[#15803D]">
                              {it.receivedQty}
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums text-[#C81E1E]">
                              {it.damagedQty}
                            </td>
                            {showCostData ? (
                              <td className="adm-tabular whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums text-[var(--adm-text)]">
                                {typeof it.unitCostVnd === 'number'
                                  ? FORMAT_VND(it.unitCostVnd)
                                  : '—'}
                              </td>
                            ) : null}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </article>
            );
          })
        )}
      </div>

      <PaginationBar
        page={transfersPag.page}
        pageSize={transfersPag.pageSize}
        totalItems={transfersPag.totalItems}
        onPageChange={transfersPag.setPage}
        onPageSizeChange={transfersPag.setPageSize}
        pageSizeOptions={transfersPag.pageSizeOptions}
        itemLabel="phiếu điều chuyển"
        className="rounded-2xl"
      />

      {/* Plain-Vietnamese Receive Modal */}
      {receivingOrder ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Xác nhận cửa hàng nhận hàng điều chuyển"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <form
            onSubmit={handleSubmitReceive}
            className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-[#15803D]/35 bg-[var(--adm-surface-subtle)] p-6 text-xs shadow-2xl"
          >
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[#15803D]">
              Bước 2 · Kiểm đếm nhận kiện · {receivingOrder.transferCode}
            </p>
            <h3 className="font-editorial mt-1 text-2xl text-[var(--adm-text)] sm:text-3xl">
              Xác nhận nhận hàng tại{' '}
              {friendlyWh(receivingOrder.toWarehouseCode)}
            </h3>
            <p className="mt-1 leading-relaxed text-[var(--adm-text-muted)]">
              Chuyến hàng gửi từ{' '}
              <strong className="text-[var(--adm-text)]">
                {friendlyWh(receivingOrder.fromWarehouseCode)}
              </strong>
              . Hệ thống đã điền sẵn <strong>100% số chiếc nhận tốt</strong> để
              cộng ngay lên kệ bán — chỉ chỉnh lại nếu có chiếc bị lỗi/hỏng khi
              vận chuyển.
            </p>

            <div className="mt-4 space-y-3">
              {receiveLines.map((line, idx) => (
                <div
                  key={line.transferItemId}
                  className="space-y-2.5 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <SkuVisualCell
                      skuId={line.skuId}
                      skuCode={line.skuCode}
                      skuLookupMap={skuLookupMap}
                      compact
                    />
                    <span className="whitespace-nowrap rounded-full border border-sky-600/35 bg-sky-50 px-2.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-sky-900">
                      Đang giao tới Shop: {line.remainingInTransit} chiếc
                    </span>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block">
                      <span className="text-[11px] font-semibold text-[#15803D]">
                        Số chiếc nhận tốt lên kệ
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={line.remainingInTransit}
                        value={line.acceptedQty}
                        onChange={(e) => {
                          const acc = Math.max(0, Number(e.target.value) || 0);
                          setReceiveLines((prev) =>
                            prev.map((x, i) => {
                              if (i !== idx) return x;
                              const clampedAcc = Math.min(
                                x.remainingInTransit,
                                acc,
                              );
                              const clampedDmg = Math.min(
                                x.damagedQty,
                                Math.max(0, x.remainingInTransit - clampedAcc),
                              );
                              return {
                                ...x,
                                acceptedQty: clampedAcc,
                                damagedQty: clampedDmg,
                              };
                            }),
                          );
                        }}
                        className="mt-1 w-full rounded-xl border border-[#15803D]/35 bg-[#ECFDF5] px-3 py-1.5 font-mono text-xs font-semibold tabular-nums text-[#15803D]"
                      />
                    </label>
                    <label className="block">
                      <span className="text-[11px] font-semibold text-[#C81E1E]">
                        Số chiếc hư hỏng khi vận chuyển (nếu có)
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={line.remainingInTransit}
                        value={line.damagedQty}
                        onChange={(e) => {
                          const dmg = Math.max(0, Number(e.target.value) || 0);
                          setReceiveLines((prev) =>
                            prev.map((x, i) => {
                              if (i !== idx) return x;
                              const clampedDmg = Math.min(
                                x.remainingInTransit,
                                dmg,
                              );
                              const clampedAcc = Math.min(
                                x.acceptedQty,
                                Math.max(0, x.remainingInTransit - clampedDmg),
                              );
                              return {
                                ...x,
                                acceptedQty: clampedAcc,
                                damagedQty: clampedDmg,
                              };
                            }),
                          );
                        }}
                        className="mt-1 w-full rounded-xl border border-[#C81E1E]/35 bg-[#FEF2F2] px-3 py-1.5 font-mono text-xs font-semibold tabular-nums text-[#C81E1E]"
                      />
                    </label>
                  </div>

                  {line.acceptedQty + line.damagedQty <
                  line.remainingInTransit ? (
                    <p className="text-[11px] font-medium text-[#B45309]">
                      Nhận trước một phần: còn{' '}
                      {line.remainingInTransit -
                        line.acceptedQty -
                        line.damagedQty}{' '}
                      chiếc tiếp tục ở trạng thái đang vận chuyển cho đợt nhận
                      tiếp theo.
                    </p>
                  ) : null}
                </div>
              ))}

              <input
                type="text"
                value={receiveNote}
                onChange={(e) => setReceiveNote(e.target.value)}
                placeholder="Ghi chú khi nhận kiện (VD: Đủ nguyên niêm phong, thùng khô ráo)..."
                className="w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-[var(--adm-text)]"
              />
            </div>

            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => setReceivingOrder(null)}
                className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-[var(--adm-text-muted)]"
              >
                Đóng
              </button>
              <button
                type="submit"
                disabled={busyKey === `receive-${receivingOrder.id}`}
                className="whitespace-nowrap rounded-full bg-[#15803D] px-6 py-2 font-semibold text-white disabled:opacity-50"
              >
                {busyKey === `receive-${receivingOrder.id}`
                  ? 'Đang cộng tồn lên kệ...'
                  : '✓ Xác nhận cộng hàng lên kệ bán'}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </section>
  );
}
