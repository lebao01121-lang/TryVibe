'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import {
  MediaAssetType,
  RtvStatus,
  type GoodsReceiptDTO,
  type ReturnToVendorDTO,
  type StockLevelAdminDto,
  type SupplierDebitNoteDTO,
  type WarehouseDto,
} from '@atelier/contracts';
import {
  adminFetch,
  adminFetchBlob,
  extractList,
  normalizeAdminMediaUrl,
  triggerBlobDownload,
} from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { AdminModalShell } from '../../AdminModalShell';
import { emitPortalToast } from '../../PortalToastBanner';
import { SkuVisualCell } from './SkuVisualCell';
import {
  CANONICAL_PO_STATUS_BADGES,
  FORMAT_VND,
  RTV_STATUS_LABELS_VI,
  RTV_STATUS_STYLE,
  formatDateTime,
  formatFriendlyWarehouseName,
  formatHumanSkuDisplay,
  isPoStatusEligibleForGrn,
  resolvePoCanonicalStatus,
  uploadProcurementPhotoToMinio,
  type ExtendedPurchaseOrder,
  type ExtendedSupplier,
  type HumanSkuDisplayMeta,
  type MergedCatalogSkuOption,
} from './procurement-utils';

export interface InboundGrnRtvPanelProps {
  suppliers: readonly ExtendedSupplier[];
  purchaseOrders: readonly ExtendedPurchaseOrder[];
  goodsReceipts: readonly GoodsReceiptDTO[];
  warehouses: readonly WarehouseDto[];
  uniqueSkus: readonly MergedCatalogSkuOption[];
  rawStockLevels?: readonly StockLevelAdminDto[];
  skuLookupMap: ReadonlyMap<string, HumanSkuDisplayMeta>;
  preselectedPoId?: string;
  activeView?: 'GRN' | 'RTV';
  onSwitchActiveView?: (next: 'GRN' | 'RTV') => void;
  openGrnDrawerSignal?: number;
  openRtvDrawerSignal?: number;
  rtvPrefillDraft?: {
    token: number;
    warehouseCode?: string;
    skuId?: string;
    skuCode?: string;
    qty?: number;
    reason?: string;
  } | null;
  grnSearchExternal?: {
    token: number;
    query: string;
  } | null;
  showCostData: boolean;
  onRefresh: () => Promise<void>;
  onJumpToApForGrn?: (grn: GoodsReceiptDTO) => void;
  onJumpToFifoForGrn?: (grn: GoodsReceiptDTO) => void;
}

interface GrnLineDraft {
  poItemId: string;
  skuId: string;
  skuCode: string;
  orderedQty: number;
  alreadyAccepted: number;
  receivedQty: number;
  acceptedQty: number;
  rejectedDefectQty: number;
  batchCode: string;
  defectReasonCode: string;
  qcPhotoUrl: string;
}

const DEFECT_REASONS = [
  { value: '', label: 'Không có lỗi' },
  { value: 'STITCH_DEFECT', label: 'Lỗi đường may / chỉ thừa' },
  { value: 'FABRIC_STAIN', label: 'Ố bẩn / rách vải' },
  { value: 'WRONG_SIZE_SPEC', label: 'Sai thông số rập / size' },
  { value: 'COLOR_MISMATCH', label: 'Sai màu nhuộm so với mẫu' },
  { value: 'DAMAGED_TRANSIT', label: 'Hư hỏng trong vận chuyển' },
] as const;

export function InboundGrnRtvPanel({
  suppliers,
  purchaseOrders,
  goodsReceipts,
  warehouses,
  uniqueSkus,
  rawStockLevels,
  skuLookupMap,
  preselectedPoId,
  activeView,
  onSwitchActiveView,
  openGrnDrawerSignal = 0,
  openRtvDrawerSignal = 0,
  rtvPrefillDraft,
  grnSearchExternal,
  showCostData,
  onRefresh,
  onJumpToApForGrn,
  onJumpToFifoForGrn,
}: InboundGrnRtvPanelProps) {
  const [rtvs, setRtvs] = useState<ReturnToVendorDTO[]>([]);
  const [debitNotes, setDebitNotes] = useState<SupplierDebitNoteDTO[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [uploadingPhotoKey, setUploadingPhotoKey] = useState<string | null>(
    null,
  );
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // GRN & RTV drawer/view state (Table-First + Create-in-Drawer)
  const [internalView, setInternalView] = useState<'GRN' | 'RTV'>('GRN');
  const effectiveView = activeView ?? internalView;
  const switchView = useCallback(
    (next: 'GRN' | 'RTV') => {
      if (onSwitchActiveView) onSwitchActiveView(next);
      else setInternalView(next);
    },
    [onSwitchActiveView],
  );
  const [showGrnDrawer, setShowGrnDrawer] = useState(Boolean(preselectedPoId));
  const [selectedPoId, setSelectedPoId] = useState(preselectedPoId || '');
  const [carrierReceiptPhotoUrl, setCarrierReceiptPhotoUrl] = useState('');
  const [grnNote, setGrnNote] = useState('');
  const [freightCostVnd, setFreightCostVnd] = useState(0);
  const [importDutyVnd, setImportDutyVnd] = useState(0);
  const [packagingCostVnd, setPackagingCostVnd] = useState(0);
  const [grnLines, setGrnLines] = useState<GrnLineDraft[]>([]);
  const [grnSearchQuery, setGrnSearchQuery] = useState('');

  // RTV form state
  const rtvLineSeqRef = useRef(1);
  const [showRtvForm, setShowRtvForm] = useState(false);
  const [rtvSupplierId, setRtvSupplierId] = useState(suppliers[0]?.id ?? '');
  const [rtvGrnId, setRtvGrnId] = useState('');
  const [rtvWarehouseCode, setRtvWarehouseCode] = useState(
    warehouses[0]?.code || 'CENTRAL_WH',
  );
  const [onlyDamagedSkus, setOnlyDamagedSkus] = useState(true);
  const [rtvLines, setRtvLines] = useState<
    Array<{
      rowId: string;
      skuId: string;
      qty: number;
      defectReasonCode: string;
    }>
  >([
    {
      rowId: 'rtv-line-1',
      skuId: uniqueSkus[0]?.skuId ?? '',
      qty: 1,
      defectReasonCode: 'STITCH_DEFECT',
    },
  ]);
  const [rtvReason, setRtvReason] = useState(
    'Trả hàng lỗi kiểm hàng về xưởng và tự động trừ vào tiền nợ xưởng',
  );

  const lastRtvTokenRef = useRef<number | null>(null);
  const lastGrnSearchTokenRef = useRef<number | null>(null);

  const loadRtvData = useCallback(async () => {
    const [rtvRes, dnRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/procurement/rtvs'),
      adminFetch<unknown>('/api/v1/admin/procurement/debit-notes'),
    ]);
    if (rtvRes.ok) {
      setRtvs(extractList<ReturnToVendorDTO>(rtvRes.data, ['items', 'rtvs']));
    }
    if (dnRes.ok) {
      setDebitNotes(
        extractList<SupplierDebitNoteDTO>(dnRes.data, ['items', 'debitNotes']),
      );
    }
  }, []);

  useEffect(() => {
    void loadRtvData();
  }, [loadRtvData]);

  useEffect(() => {
    if (preselectedPoId) {
      setSelectedPoId(preselectedPoId);
      setShowGrnDrawer(true);
    }
  }, [preselectedPoId]);

  useEffect(() => {
    if (openGrnDrawerSignal > 0) {
      setShowGrnDrawer(true);
    }
  }, [openGrnDrawerSignal]);

  useEffect(() => {
    if (openRtvDrawerSignal > 0) {
      setShowRtvForm(true);
    }
  }, [openRtvDrawerSignal]);

  useEffect(() => {
    if (
      !rtvPrefillDraft ||
      lastRtvTokenRef.current === rtvPrefillDraft.token
    ) {
      return;
    }
    lastRtvTokenRef.current = rtvPrefillDraft.token;
    switchView('RTV');
    setShowRtvForm(true);
    if (rtvPrefillDraft.warehouseCode) {
      setRtvWarehouseCode(rtvPrefillDraft.warehouseCode);
    }
    let resolvedSkuId = rtvPrefillDraft.skuId || '';
    if (!resolvedSkuId && rtvPrefillDraft.skuCode) {
      const matched = uniqueSkus.find(
        (s) =>
          (s.skuCode || '').toUpperCase() ===
          rtvPrefillDraft.skuCode!.toUpperCase(),
      );
      if (matched) resolvedSkuId = matched.skuId;
    }
    const resolvedQty =
      typeof rtvPrefillDraft.qty === 'number' && rtvPrefillDraft.qty > 0
        ? rtvPrefillDraft.qty
        : 1;
    if (resolvedSkuId) {
      rtvLineSeqRef.current += 1;
      setRtvLines([
        {
          rowId: `rtv-line-${rtvLineSeqRef.current}`,
          skuId: resolvedSkuId,
          qty: resolvedQty,
          defectReasonCode: 'STITCH_DEFECT',
        },
      ]);
    }
    if (rtvPrefillDraft.reason) {
      setRtvReason(rtvPrefillDraft.reason);
    }
  }, [rtvPrefillDraft, uniqueSkus, switchView]);

  useEffect(() => {
    if (
      !grnSearchExternal ||
      lastGrnSearchTokenRef.current === grnSearchExternal.token
    ) {
      return;
    }
    lastGrnSearchTokenRef.current = grnSearchExternal.token;
    setGrnSearchQuery(grnSearchExternal.query);
  }, [grnSearchExternal]);

  const receivablePos = useMemo(
    () =>
      purchaseOrders.filter((p) =>
        isPoStatusEligibleForGrn(resolvePoCanonicalStatus(p)),
      ),
    [purchaseOrders],
  );

  const activePo = useMemo(
    () =>
      receivablePos.find((p) => p.id === selectedPoId) ??
      receivablePos[0] ??
      null,
    [receivablePos, selectedPoId],
  );

  useEffect(() => {
    if (!activePo) {
      setGrnLines([]);
      return;
    }
    const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    setGrnLines(
      activePo.items.map((it) => {
        const remaining = Math.max(0, it.orderedQty - it.acceptedQty);
        return {
          poItemId: it.id,
          skuId: it.skuId,
          skuCode: it.skuCode,
          orderedQty: it.orderedQty,
          alreadyAccepted: it.acceptedQty,
          receivedQty: remaining,
          acceptedQty: remaining,
          rejectedDefectQty: 0,
          batchCode: `LOT-${ymd}-${it.skuCode.slice(-6).toUpperCase()}`,
          defectReasonCode: '',
          qcPhotoUrl: '',
        };
      }),
    );
  }, [activePo]);

  const prefillRtvFromGrn = useCallback(
    (grn: GoodsReceiptDTO, openForm = true) => {
      if (openForm) {
        switchView('RTV');
        setShowRtvForm(true);
      }
      setRtvGrnId(grn.id);
      if (grn.supplierId) setRtvSupplierId(grn.supplierId);
      if (grn.warehouseCode) setRtvWarehouseCode(grn.warehouseCode);

      const defectiveItems = (grn.items ?? []).filter(
        (it) => it.rejectedDefectQty > 0,
      );
      const sourceItems =
        defectiveItems.length > 0 ? defectiveItems : (grn.items ?? []);

      if (sourceItems.length > 0) {
        setOnlyDamagedSkus(false);
        setRtvLines(
          sourceItems.map((it) => {
            rtvLineSeqRef.current += 1;
            return {
              rowId: `rtv-line-${rtvLineSeqRef.current}`,
              skuId: it.skuId,
              qty: Math.max(
                1,
                it.rejectedDefectQty > 0 ? it.rejectedDefectQty : 1,
              ),
              defectReasonCode: it.defectReasonCode || 'STITCH_DEFECT',
            };
          }),
        );
      }

      setRtvReason(
        `Trả hàng lỗi từ phiếu nhận ${grn.grnNumber}${grn.poNumber ? ` (${grn.poNumber})` : ''} để trừ công nợ xưởng`,
      );
    },
    [switchView],
  );

  const handleUploadCarrierReceiptPhoto = async (
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setUploadingPhotoKey('carrier-receipt');
    const uploaded = await uploadProcurementPhotoToMinio(
      file,
      MediaAssetType.PAYMENT_ADVICE,
    );
    setUploadingPhotoKey(null);
    if (!uploaded.ok) {
      setFeedback({ kind: 'error', message: uploaded.error });
      return;
    }
    setCarrierReceiptPhotoUrl(uploaded.url);
    emitPortalToast({
      kind: 'success',
      message: `Đã đính kèm ảnh biên nhận giao hàng "${file.name}".`,
    });
  };

  const handleUploadQcDefectPhoto = async (
    poItemId: string,
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setUploadingPhotoKey(`qc-${poItemId}`);
    const uploaded = await uploadProcurementPhotoToMinio(
      file,
      MediaAssetType.PAYMENT_ADVICE,
    );
    setUploadingPhotoKey(null);
    if (!uploaded.ok) {
      setFeedback({ kind: 'error', message: uploaded.error });
      return;
    }
    setGrnLines((prev) =>
      prev.map((r) =>
        r.poItemId === poItemId ? { ...r, qcPhotoUrl: uploaded.url } : r,
      ),
    );
    emitPortalToast({
      kind: 'success',
      message: `Đã đính kèm ảnh chụp hàng lỗi "${file.name}".`,
    });
  };

  const handleCreateGrn = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!activePo) return;
    const validLines = grnLines.filter((l) => l.receivedQty > 0);
    if (validLines.length === 0) {
      setFeedback({
        kind: 'error',
        message: 'Cần nhập ít nhất 1 mẫu có số lượng thực nhận > 0.',
      });
      return;
    }
    const missingDefectReason = validLines.find(
      (l) => l.rejectedDefectQty > 0 && !l.defectReasonCode.trim(),
    );
    if (missingDefectReason) {
      setFeedback({
        kind: 'error',
        message: `Mẫu ${missingDefectReason.skuCode} có SL Lỗi (${missingDefectReason.rejectedDefectQty}) > 0 — vui lòng chọn Lý do lỗi để tiện trả xưởng.`,
      });
      return;
    }
    setBusyKey('create-grn');
    setFeedback(null);
    const res = await adminFetch<GoodsReceiptDTO>(
      '/api/v1/admin/procurement/goods-receipts',
      {
        method: 'POST',
        body: JSON.stringify({
          poId: activePo.id,
          warehouseCode: activePo.warehouseCode,
          note: grnNote.trim() || undefined,
          carrierReceiptPhotoUrl: carrierReceiptPhotoUrl.trim() || null,
          freightCostVnd: Math.max(0, Number(freightCostVnd) || 0),
          importDutyVnd: Math.max(0, Number(importDutyVnd) || 0),
          packagingCostVnd: Math.max(0, Number(packagingCostVnd) || 0),
          items: validLines.map((l) => ({
            poItemId: l.poItemId,
            skuId: l.skuId,
            receivedQty: l.receivedQty,
            acceptedQty: l.acceptedQty,
            rejectedDefectQty: l.rejectedDefectQty,
            batchCode: l.batchCode.trim() || 'LOT-DEFAULT',
            defectReasonCode: l.defectReasonCode.trim() || null,
            qcPhotos: l.qcPhotoUrl.trim() ? [l.qcPhotoUrl.trim()] : [],
          })),
        }),
      },
    );
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Không thể lưu phiếu kiểm nhận kho.',
      });
      return;
    }
    const msg = `Đã kiểm nhận kho ${res.data?.grnNumber || ''} — hàng đạt đã cộng lên kệ bán, hàng lỗi đã tách riêng và tiền đặt cọc đã tự khấu trừ!`;
    setFeedback({ kind: 'success', message: msg });
    emitPortalToast({ kind: 'success', message: msg });
    setCarrierReceiptPhotoUrl('');
    setShowGrnDrawer(false);
    await onRefresh();
  };

  const damagedQtyBySkuAtRtvWh = useMemo(() => {
    const map = new Map<string, number>();
    const sourceRows = rawStockLevels ?? uniqueSkus;
    for (const row of sourceRows) {
      if (row.warehouseCode !== rtvWarehouseCode) continue;
      const dmg =
        typeof (row as { damagedQty?: unknown }).damagedQty === 'number'
          ? Math.max(0, (row as { damagedQty: number }).damagedQty)
          : 0;
      if (dmg > 0) {
        map.set(row.skuId, (map.get(row.skuId) ?? 0) + dmg);
      }
    }
    return map;
  }, [rawStockLevels, uniqueSkus, rtvWarehouseCode]);

  const sortedRtvSkuOptions = useMemo(() => {
    const hasAnyDamaged = damagedQtyBySkuAtRtvWh.size > 0;
    const base =
      onlyDamagedSkus && hasAnyDamaged
        ? uniqueSkus.filter(
            (s) => (damagedQtyBySkuAtRtvWh.get(s.skuId) ?? 0) > 0,
          )
        : [...uniqueSkus];
    return [...base].sort((a, b) => {
      const dmgA = damagedQtyBySkuAtRtvWh.get(a.skuId) ?? 0;
      const dmgB = damagedQtyBySkuAtRtvWh.get(b.skuId) ?? 0;
      if (dmgA !== dmgB) return dmgB - dmgA;
      return (a.skuCode || a.skuId).localeCompare(b.skuCode || b.skuId, 'vi');
    });
  }, [uniqueSkus, damagedQtyBySkuAtRtvWh, onlyDamagedSkus]);

  const handleAddRtvLine = () => {
    rtvLineSeqRef.current += 1;
    const nextSku =
      sortedRtvSkuOptions.find(
        (s) => !rtvLines.some((l) => l.skuId === s.skuId),
      ) ??
      sortedRtvSkuOptions[0] ??
      uniqueSkus[0];
    const dmg = nextSku ? (damagedQtyBySkuAtRtvWh.get(nextSku.skuId) ?? 0) : 0;
    setRtvLines((prev) => [
      ...prev,
      {
        rowId: `rtv-line-${rtvLineSeqRef.current}`,
        skuId: nextSku?.skuId ?? '',
        qty: dmg > 0 ? dmg : 1,
        defectReasonCode: 'STITCH_DEFECT',
      },
    ]);
  };

  const handleCreateRtv = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const supId = rtvSupplierId || suppliers[0]?.id || '';
    const validLines = rtvLines.filter((l) => l.skuId && l.qty > 0);
    if (!supId || validLines.length === 0) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng chọn xưởng và ít nhất 1 mẫu đồ lỗi cần trả.',
      });
      return;
    }
    setBusyKey('create-rtv');
    const res = await adminFetch<ReturnToVendorDTO>(
      '/api/v1/admin/procurement/rtvs',
      {
        method: 'POST',
        body: JSON.stringify({
          supplierId: supId,
          grnId: rtvGrnId || null,
          warehouseCode: rtvWarehouseCode,
          reason: rtvReason.trim(),
          items: validLines.map((l) => ({
            skuId: l.skuId,
            qty: Math.max(1, Number(l.qty) || 1),
            defectReasonCode: l.defectReasonCode || 'STITCH_DEFECT',
          })),
        }),
      },
    );
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || 'Không thể lập phiếu trả hàng lỗi về xưởng.',
      });
      return;
    }
    emitPortalToast({
      kind: 'success',
      message: `Đã lập phiếu trả xưởng ${res.data?.rtvNumber} (${validLines.length} mẫu).`,
    });
    setShowRtvForm(false);
    await loadRtvData();
  };

  const handleApproveRtv = async (rtvId: string) => {
    setBusyKey(`approve-${rtvId}`);
    const res = await adminFetch(
      `/api/v1/admin/procurement/rtvs/${encodeURIComponent(rtvId)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Duyệt phiếu trả xưởng thất bại.',
      });
      return;
    }
    await loadRtvData();
  };

  const handleShipRtv = async (rtvId: string) => {
    setBusyKey(`ship-${rtvId}`);
    const res = await adminFetch(
      `/api/v1/admin/procurement/rtvs/${encodeURIComponent(rtvId)}/ship`,
      {
        method: 'POST',
        body: JSON.stringify({ carrierName: 'Chành xe / Xe xưởng thu hồi' }),
      },
    );
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          'Xuất trả hàng lỗi thất bại (kiểm tra số lượng hàng lỗi đang giữ tại kho).',
      });
      return;
    }
    emitPortalToast({
      kind: 'success',
      message:
        'Đã xác nhận gửi trả hàng lỗi về xưởng và tự động trừ tiền vào công nợ xưởng!',
    });
    await Promise.all([loadRtvData(), onRefresh()]);
  };

  const handleDownloadRtvSlip = async (rtv: ReturnToVendorDTO) => {
    setBusyKey(`slip-${rtv.id}`);
    const res = await adminFetchBlob(
      `/api/v1/admin/procurement/rtvs/${encodeURIComponent(rtv.id)}/slip-pdf`,
    );
    setBusyKey(null);
    if (!res.ok || !res.data) {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Không thể tải phiếu trả hàng PDF.',
      });
      return;
    }
    triggerBlobDownload(res.data, `${rtv.rtvNumber}-phieu-tra-hang.pdf`);
  };

  const filteredGrns = useMemo(() => {
    const q = grnSearchQuery.trim().toLowerCase();
    if (!q) return goodsReceipts;
    return goodsReceipts.filter((g) => {
      const friendlyWh = formatFriendlyWarehouseName(
        g.warehouseCode,
        warehouses,
      );
      return (
        g.grnNumber.toLowerCase().includes(q) ||
        (g.poNumber || '').toLowerCase().includes(q) ||
        g.warehouseCode.toLowerCase().includes(q) ||
        friendlyWh.toLowerCase().includes(q)
      );
    });
  }, [goodsReceipts, grnSearchQuery, warehouses]);

  const filteredRtvs = useMemo(() => {
    const q = grnSearchQuery.trim().toLowerCase();
    if (!q || !q.startsWith('rtv-')) return rtvs;
    return rtvs.filter((r) => r.rtvNumber.toLowerCase().includes(q));
  }, [rtvs, grnSearchQuery]);

  const grnPag = usePagination(filteredGrns, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [filteredGrns.length, grnSearchQuery],
  });
  const rtvPag = usePagination(filteredRtvs, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [filteredRtvs.length, grnSearchQuery],
  });
  const debitNotesPag = usePagination(debitNotes, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [debitNotes.length],
  });

  return (
    <div data-testid="inbound-grn-rtv-panel" className="space-y-6">
      {feedback ? (
        <p
          role="status"
          className={`rounded-2xl border px-4 py-2.5 text-xs ${
            feedback.kind === 'success'
              ? 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]'
              : 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]'
          }`}
        >
          {feedback.message}
        </p>
      ) : null}

      {/* TABLE-FIRST VIEW 1: GRN RECEIPTS LIST + SLIDE-OVER RECEIVING DRAWER */}
      {!activeView ? (
        <div
          role="tablist"
          aria-label="Chọn danh sách phiếu kiểm nhận hoặc phiếu trả hàng lỗi"
          className="inline-flex flex-wrap gap-1.5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-1 text-xs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={effectiveView === 'GRN'}
            onClick={() => switchView('GRN')}
            className={`rounded-lg px-3.5 py-1.5 font-semibold transition-colors ${
              effectiveView === 'GRN'
                ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-xs'
                : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
            }`}
          >
            Phiếu kiểm nhận kho ({filteredGrns.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveView === 'RTV'}
            onClick={() => switchView('RTV')}
            className={`rounded-lg px-3.5 py-1.5 font-semibold transition-colors ${
              effectiveView === 'RTV'
                ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-xs'
                : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
            }`}
          >
            Phiếu trả hàng lỗi ({filteredRtvs.length})
          </button>
        </div>
      ) : null}

      {effectiveView === 'GRN' ? (
        <section className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-editorial text-2xl text-[var(--adm-text)]">
                Danh sách Phiếu kiểm nhận kho ({filteredGrns.length})
              </h3>
              <p className="mt-0.5 text-xs text-[var(--adm-text-muted)]">
                Lịch sử các lô hàng đã kiểm đếm về kho, tách riêng số lượng đạt
                và số lượng lỗi cần trả xưởng.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="search"
                value={grnSearchQuery}
                onChange={(e) => setGrnSearchQuery(e.target.value)}
                placeholder="Tìm mã phiếu nhận, mã đơn, tên kho..."
                className="w-56 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs text-[var(--adm-text)]"
              />
              <button
                type="button"
                data-testid="btn-open-grn-drawer"
                onClick={() => setShowGrnDrawer(true)}
                className="rounded-full bg-[#15803D] px-4 py-2 text-xs font-semibold text-white hover:bg-[#166534]"
              >
                + Kiểm nhận lô hàng về
              </button>
            </div>
          </div>

          <div className="mt-4 overflow-x-auto w-full rounded-xl border border-[var(--adm-border)]">
            <table className="w-full min-w-[680px] text-left text-xs">
              <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10.5px] uppercase tracking-wider text-[var(--adm-text-muted)]">
                <tr>
                  <th className="whitespace-nowrap px-3.5 py-2.5">
                    Mã phiếu nhận / Đơn đặt
                  </th>
                  <th className="whitespace-nowrap px-3.5 py-2.5">Kho nhận</th>
                  <th className="whitespace-nowrap px-3.5 py-2.5 text-right">
                    Hàng đẹp cộng tồn
                  </th>
                  <th className="whitespace-nowrap px-3.5 py-2.5 text-right">
                    Hàng lỗi giữ riêng
                  </th>
                  <th className="whitespace-nowrap px-3.5 py-2.5">
                    Thời gian nhận
                  </th>
                  <th className="whitespace-nowrap px-3.5 py-2.5 text-right">
                    Thao tác tiếp theo
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--adm-border)]">
                {grnPag.paginatedItems.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-4 py-7 text-center text-xs text-[var(--adm-text-muted)]"
                    >
                      Chưa có phiếu kiểm nhận kho nào khớp bộ lọc.
                    </td>
                  </tr>
                ) : (
                  grnPag.paginatedItems.map((grn) => (
                    <tr
                      key={grn.id}
                      className="hover:bg-[var(--adm-surface-subtle)]"
                    >
                      <td className="whitespace-nowrap px-3.5 py-2.5 font-mono font-semibold tabular-nums text-[var(--adm-text)]">
                        {grn.grnNumber}
                        {grn.poNumber ? (
                          <span className="ml-1.5 font-normal text-[var(--adm-text-muted)]">
                            · {grn.poNumber}
                          </span>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-[var(--adm-text)]">
                        {formatFriendlyWarehouseName(
                          grn.warehouseCode,
                          warehouses,
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono font-semibold tabular-nums text-[#15803D]">
                        +{grn.totalAcceptedQty} chiếc
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono font-semibold tabular-nums text-[#C81E1E]">
                        {grn.totalRejectedQty} chiếc
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 font-mono text-[11px] tabular-nums text-[var(--adm-text-muted)]">
                        {formatDateTime(grn.createdAt)}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right">
                        <div className="inline-flex shrink-0 items-center justify-end gap-1.5">
                          {grn.totalRejectedQty > 0 ? (
                            <button
                              type="button"
                              data-testid={`grn-create-rtv-btn-${grn.id}`}
                              onClick={() => prefillRtvFromGrn(grn, true)}
                              className="whitespace-nowrap rounded-lg border border-[#C81E1E]/40 bg-[#FEF2F2] px-2.5 py-1 text-[11px] font-semibold text-[#C81E1E] hover:bg-[#FEE2E2]"
                            >
                              Lập phiếu trả xưởng
                            </button>
                          ) : null}
                          {onJumpToApForGrn ? (
                            <button
                              type="button"
                              data-testid={`grn-open-ap-btn-${grn.id}`}
                              onClick={() => onJumpToApForGrn(grn)}
                              className="whitespace-nowrap rounded-lg bg-[var(--adm-text)] px-2.5 py-1 text-[11px] font-semibold text-[var(--adm-surface)]"
                            >
                              Quét QR thanh toán
                            </button>
                          ) : null}
                          {onJumpToFifoForGrn ? (
                            <button
                              type="button"
                              data-testid={`grn-jump-fifo-btn-${grn.id}`}
                              onClick={() => onJumpToFifoForGrn(grn)}
                              className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                            >
                              Xem lô giá vốn ↗
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={grnPag.page}
            pageSize={grnPag.pageSize}
            totalItems={grnPag.totalItems}
            onPageChange={grnPag.setPage}
            onPageSizeChange={grnPag.setPageSize}
            pageSizeOptions={grnPag.pageSizeOptions}
            itemLabel="phiếu kiểm nhận"
            compact
            className="mt-3 rounded-2xl border border-[var(--adm-border)]"
          />
        </section>
      ) : null}

      {/* SLIDE-OVER DRAWER: GRN RECEIVING AGAINST SENT OR CONFIRMED PO */}
      <AdminModalShell
        open={showGrnDrawer}
        layout="drawer"
        ariaLabel="Kiểm nhận hàng đặt xưởng về kho"
        maxWidthClassName="max-w-4xl"
        eyebrow=""
        title="Kiểm nhận hàng đặt xưởng về kho (Tách riêng hàng đẹp & đồ lỗi)"
        onClose={() => setShowGrnDrawer(false)}
      >
        {receivablePos.length === 0 ? (
          <p className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4 text-xs text-[var(--adm-text-muted)]">
            Hiện chưa có đơn đặt xưởng nào đang chờ hàng về. Hãy đánh dấu Đã gửi
            Zalo trên đơn đặt xưởng, hoặc bấm &ldquo;+ Nhập nhanh hàng có sẵn (1
            bước)&rdquo; nếu bạn lấy sỉ trực tiếp.
          </p>
        ) : (
          <form
            onSubmit={(e) => void handleCreateGrn(e)}
            className="space-y-4 text-xs"
          >
            <div className="grid gap-3 md:grid-cols-3">
              <label className="text-xs text-[var(--adm-text-muted)]">
                Chọn đơn đặt xưởng vừa giao tới kho
                <select
                  value={activePo?.id || ''}
                  onChange={(e) => setSelectedPoId(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs text-[var(--adm-text)]"
                >
                  {receivablePos.map((p) => {
                    const canon = resolvePoCanonicalStatus(p);
                    return (
                      <option key={p.id} value={p.id}>
                        {p.poNumber} · {p.supplierName} ·{' '}
                        {formatFriendlyWarehouseName(
                          p.warehouseCode,
                          warehouses,
                        )}{' '}
                        [{CANONICAL_PO_STATUS_BADGES[canon].shortLabel}] (
                        {p.totalReceivedQty}/{p.totalOrderedQty})
                      </option>
                    );
                  })}
                </select>
              </label>

              <div className="text-xs text-[var(--adm-text-muted)]">
                <span>Ảnh phiếu giao hàng / biên nhận nhà xe (tùy chọn)</span>
                <div className="mt-1 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5">
                  <label className="cursor-pointer whitespace-nowrap rounded-full border border-[#15803D]/35 bg-[#ECFDF5] px-3 py-1 text-[11px] font-semibold text-[#15803D] hover:bg-[#D1FAE5]">
                    {uploadingPhotoKey === 'carrier-receipt'
                      ? 'Đang tải...'
                      : 'Đính kèm ảnh phiếu giao'}
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      data-testid="grn-carrier-photo-file-input"
                      disabled={uploadingPhotoKey === 'carrier-receipt'}
                      onChange={(e) => void handleUploadCarrierReceiptPhoto(e)}
                      className="hidden"
                    />
                  </label>
                  {carrierReceiptPhotoUrl ? (
                    <div className="flex min-w-0 items-center gap-1.5">
                      {normalizeAdminMediaUrl(carrierReceiptPhotoUrl) ? (
                        <a
                          href={normalizeAdminMediaUrl(carrierReceiptPhotoUrl)}
                          target="_blank"
                          rel="noreferrer"
                          className="truncate font-mono text-[11px] font-semibold text-[#15803D] underline"
                        >
                          Xem ảnh đã tải
                        </a>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => setCarrierReceiptPhotoUrl('')}
                        className="text-[11px] font-semibold text-[#C81E1E]"
                      >
                        ×
                      </button>
                    </div>
                  ) : (
                    <span className="text-[11px] text-[var(--adm-text-muted)]">
                      Chưa đính kèm
                    </span>
                  )}
                </div>
              </div>

              <label className="text-xs text-[var(--adm-text-muted)]">
                Ghi chú kiểm hàng
                <input
                  type="text"
                  value={grnNote}
                  onChange={(e) => setGrnNote(e.target.value)}
                  placeholder="VD: Nhận đủ 3 bao, có 2 áo sứt chỉ..."
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs text-[var(--adm-text)]"
                />
              </label>
            </div>

            {/* Wide, Beginner-Friendly GRN Line Rows with SkuVisualCell */}
            <div className="space-y-2">
              <div className="hidden grid-cols-12 gap-2 px-2.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--adm-text-muted)] md:grid">
                <span className="md:col-span-4">Mẫu sản phẩm · Màu · Cỡ</span>
                <span className="md:col-span-2">SL Đặt &amp; Đối chiếu</span>
                <span className="text-[#15803D] md:col-span-2">
                  SL Đạt (Cộng tồn bán)
                </span>
                <span className="text-[#C81E1E] md:col-span-2">
                  SL Lỗi (Giữ riêng trả xưởng)
                </span>
                <span className="md:col-span-2">Lý do lỗi &amp; Ảnh chụp</span>
              </div>
              {grnLines.map((line) => {
                const remainingQty = Math.max(
                  0,
                  line.orderedQty - line.alreadyAccepted,
                );
                const totalIncoming = line.acceptedQty + line.rejectedDefectQty;
                const variance = totalIncoming - remainingQty;
                const needsDefectReason =
                  line.rejectedDefectQty > 0 && !line.defectReasonCode.trim();
                return (
                  <div
                    key={line.poItemId}
                    className="grid items-center gap-2.5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-2.5 text-xs md:grid-cols-12"
                  >
                    <div className="min-w-0 md:col-span-4">
                      <SkuVisualCell
                        compact
                        skuId={line.skuId}
                        skuCode={line.skuCode}
                        skuLookupMap={skuLookupMap}
                      />
                    </div>

                    <div className="space-y-0.5 font-mono text-[10.5px] tabular-nums md:col-span-2">
                      <p className="text-[var(--adm-text)]">
                        Đặt: <strong>{line.orderedQty}</strong> · Chờ về:{' '}
                        <strong>{remainingQty}</strong>
                      </p>
                      <span
                        data-testid={`grn-line-variance-${line.poItemId}`}
                        className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          variance === 0
                            ? 'bg-[#ECFDF5] text-[#15803D]'
                            : variance > 0
                              ? 'bg-[#FFFBEB] text-[#B45309]'
                              : 'bg-[#EFF6FF] text-[#1D4ED8]'
                        }`}
                      >
                        {variance === 0
                          ? '✓ Đủ số lượng'
                          : variance > 0
                            ? `Giao dư +${variance}`
                            : `Còn thiếu ${Math.abs(variance)} sp`}
                      </span>
                    </div>

                    <div className="md:col-span-2">
                      <input
                        type="number"
                        min={0}
                        aria-label={`SL Đạt ${line.skuCode}`}
                        value={line.acceptedQty}
                        onChange={(e) => {
                          const acc = Math.max(0, Number(e.target.value) || 0);
                          setGrnLines((prev) =>
                            prev.map((r) =>
                              r.poItemId === line.poItemId
                                ? {
                                    ...r,
                                    acceptedQty: acc,
                                    receivedQty: acc + r.rejectedDefectQty,
                                  }
                                : r,
                            ),
                          );
                        }}
                        className="w-full rounded-lg border border-[#15803D]/40 bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs font-semibold tabular-nums text-[#15803D]"
                        placeholder="SL Đạt"
                      />
                    </div>

                    <div className="md:col-span-2">
                      <input
                        type="number"
                        min={0}
                        aria-label={`SL Lỗi ${line.skuCode}`}
                        value={line.rejectedDefectQty}
                        onChange={(e) => {
                          const rej = Math.max(0, Number(e.target.value) || 0);
                          setGrnLines((prev) =>
                            prev.map((r) =>
                              r.poItemId === line.poItemId
                                ? {
                                    ...r,
                                    rejectedDefectQty: rej,
                                    receivedQty: r.acceptedQty + rej,
                                    defectReasonCode:
                                      rej === 0 ? '' : r.defectReasonCode,
                                  }
                                : r,
                            ),
                          );
                        }}
                        className="w-full rounded-lg border border-[#C81E1E]/40 bg-[var(--adm-surface)] px-3 py-2 font-mono text-xs font-semibold tabular-nums text-[#C81E1E]"
                        placeholder="SL Lỗi"
                      />
                    </div>

                    <div className="space-y-1.5 md:col-span-2">
                      <select
                        aria-label={`Lý do lỗi ${line.skuCode}`}
                        required={line.rejectedDefectQty > 0}
                        value={line.defectReasonCode}
                        onChange={(e) =>
                          setGrnLines((prev) =>
                            prev.map((r) =>
                              r.poItemId === line.poItemId
                                ? { ...r, defectReasonCode: e.target.value }
                                : r,
                            ),
                          )
                        }
                        className={`w-full rounded-lg border bg-[var(--adm-surface)] px-2 py-1.5 text-[11px] ${
                          needsDefectReason
                            ? 'border-[#C81E1E] ring-1 ring-[#C81E1E]/40'
                            : 'border-[var(--adm-border)]'
                        }`}
                      >
                        {DEFECT_REASONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.value === '' && line.rejectedDefectQty > 0
                              ? 'Chọn lý do lỗi *'
                              : opt.label}
                          </option>
                        ))}
                      </select>
                      <div className="flex items-center gap-1">
                        <label className="cursor-pointer whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]">
                          {uploadingPhotoKey === `qc-${line.poItemId}`
                            ? 'Đang tải...'
                            : line.qcPhotoUrl
                              ? '✓ Đã chụp lỗi'
                              : 'Ảnh hàng lỗi'}
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp"
                            data-testid={`grn-qc-photo-file-${line.poItemId}`}
                            disabled={
                              uploadingPhotoKey === `qc-${line.poItemId}`
                            }
                            onChange={(e) =>
                              void handleUploadQcDefectPhoto(line.poItemId, e)
                            }
                            className="hidden"
                          />
                        </label>
                        {line.qcPhotoUrl ? (
                          <button
                            type="button"
                            onClick={() =>
                              setGrnLines((prev) =>
                                prev.map((r) =>
                                  r.poItemId === line.poItemId
                                    ? { ...r, qcPhotoUrl: '' }
                                    : r,
                                ),
                              )
                            }
                            className="text-xs font-semibold text-[#C81E1E]"
                            title="Xóa ảnh lỗi"
                          >
                            ×
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Optional Advanced Shipping Costs & Batch Codes Accordion (keeps grn-batch-code-* in DOM) */}
            <details className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-4 py-3 text-xs">
              <summary className="cursor-pointer font-medium text-[var(--adm-text)]">
                Chi phí vận chuyển &amp; Mã lô nâng cao (tùy chọn — hệ thống
                đã tự đặt mã lô mặc định)
              </summary>
              <div className="mt-3 space-y-3">
                {showCostData ? (
                  <div className="grid gap-3 md:grid-cols-3">
                    <label className="text-xs text-[var(--adm-text-muted)]">
                      Cước xe / Phí vận chuyển (VND)
                      <input
                        type="number"
                        min={0}
                        value={freightCostVnd}
                        onChange={(e) =>
                          setFreightCostVnd(
                            Math.max(0, Number(e.target.value) || 0),
                          )
                        }
                        className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 font-mono text-xs tabular-nums"
                      />
                    </label>
                    <label className="text-xs text-[var(--adm-text-muted)]">
                      Phí đóng gói / Bốc xếp (VND)
                      <input
                        type="number"
                        min={0}
                        value={packagingCostVnd}
                        onChange={(e) =>
                          setPackagingCostVnd(
                            Math.max(0, Number(e.target.value) || 0),
                          )
                        }
                        className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 font-mono text-xs tabular-nums"
                      />
                    </label>
                    <label className="text-xs text-[var(--adm-text-muted)]">
                      Thuế nhập khẩu / Phụ phí khác (VND)
                      <input
                        type="number"
                        min={0}
                        value={importDutyVnd}
                        onChange={(e) =>
                          setImportDutyVnd(
                            Math.max(0, Number(e.target.value) || 0),
                          )
                        }
                        className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 font-mono text-xs tabular-nums"
                      />
                    </label>
                  </div>
                ) : null}

                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {grnLines.map((line) => (
                    <label
                      key={line.poItemId}
                      className="block rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface)] p-2 text-[11px] text-[var(--adm-text-muted)]"
                    >
                      Mã lô theo dõi ({line.skuCode})
                      <input
                        type="text"
                        aria-label={`Mã lô ${line.skuCode}`}
                        data-testid={`grn-batch-code-${line.poItemId}`}
                        value={line.batchCode}
                        onChange={(e) =>
                          setGrnLines((prev) =>
                            prev.map((r) =>
                              r.poItemId === line.poItemId
                                ? { ...r, batchCode: e.target.value }
                                : r,
                            ),
                          )
                        }
                        className="mt-1 w-full rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-1 font-mono text-[11px] text-[var(--adm-text)]"
                      />
                    </label>
                  ))}
                </div>
              </div>
            </details>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={busyKey === 'create-grn'}
                className="rounded-full bg-[#15803D] px-5 py-2 text-xs font-semibold text-white hover:bg-[#166534] disabled:opacity-50"
              >
                {busyKey === 'create-grn'
                  ? 'Đang cộng tồn kho...'
                  : '✓ Chốt Kiểm Nhận & Cộng Tồn Kho Bán Ngay'}
              </button>
            </div>
          </form>
        )}
      </AdminModalShell>

      {/* TABLE-FIRST VIEW 2: RTV LIST + SLIDE-OVER RTV DRAWER */}
      {effectiveView === 'RTV' ? (
      <section className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-editorial text-2xl text-[var(--adm-text)]">
              Danh sách Phiếu trả hàng lỗi về xưởng ({filteredRtvs.length})
            </h3>
            <p className="text-xs text-[var(--adm-text-muted)]">
              Lập phiếu từ số hàng lỗi đang giữ riêng tại kho, in giấy kẹp vào
              bao hàng gửi lại xưởng và hệ thống tự động trừ tiền vào khoản nợ
              xưởng.
            </p>
          </div>
          <button
            type="button"
            data-testid="toggle-rtv-form-btn"
            onClick={() => setShowRtvForm(true)}
            className="rounded-full border border-[#C81E1E]/35 bg-[#FEF2F2] px-4 py-2 text-xs font-semibold text-[#C81E1E]"
          >
            + Lập phiếu trả hàng lỗi
          </button>
        </div>

        <AdminModalShell
          open={showRtvForm}
          layout="drawer"
          ariaLabel="Lập phiếu trả hàng lỗi về xưởng"
          maxWidthClassName="max-w-4xl"
          eyebrow=""
          title="Lập phiếu trả hàng lỗi về xưởng & tự động trừ tiền nợ"
          onClose={() => setShowRtvForm(false)}
        >
          <form
            onSubmit={(e) => void handleCreateRtv(e)}
            data-testid="procurement-rtv-form"
            className="space-y-3 text-xs"
          >
            <div className="grid gap-3 md:grid-cols-3">
              <label className="text-xs text-[var(--adm-text)]">
                Chọn phiếu kiểm nhận có đồ lỗi (tự điền nhanh)
                <select
                  value={rtvGrnId}
                  onChange={(e) => {
                    const nextGrnId = e.target.value;
                    setRtvGrnId(nextGrnId);
                    const picked = goodsReceipts.find(
                      (g) => g.id === nextGrnId,
                    );
                    if (picked) {
                      prefillRtvFromGrn(picked, false);
                    }
                  }}
                  className="mt-1 w-full rounded-xl border border-[#C81E1E]/35 bg-[var(--adm-surface)] px-3 py-2"
                >
                  <option value="">
                    — Chọn phiếu nhận hàng (hoặc tự chọn xưởng) —
                  </option>
                  {goodsReceipts.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.grnNumber}
                      {g.poNumber ? ` (${g.poNumber})` : ''} · Lỗi:{' '}
                      {g.totalRejectedQty} sp
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs text-[var(--adm-text)]">
                Xưởng nhận lại hàng lỗi
                <select
                  value={rtvSupplierId || suppliers[0]?.id || ''}
                  onChange={(e) => setRtvSupplierId(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#C81E1E]/35 bg-[var(--adm-surface)] px-3 py-2"
                >
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.code})
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs text-[var(--adm-text)]">
                Kho xuất trả hàng lỗi
                <select
                  value={rtvWarehouseCode}
                  onChange={(e) => setRtvWarehouseCode(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#C81E1E]/35 bg-[var(--adm-surface)] px-3 py-2"
                >
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.code}>
                      {formatFriendlyWarehouseName(w.code, warehouses)}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-semibold text-[#C81E1E]">
                  Danh sách mẫu trả xưởng ({rtvLines.length} dòng · Hàng lỗi
                  đang giữ riêng tại{' '}
                  {formatFriendlyWarehouseName(rtvWarehouseCode, warehouses)}:{' '}
                  {damagedQtyBySkuAtRtvWh.size} mẫu)
                </span>
                {damagedQtyBySkuAtRtvWh.size > 0 ? (
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--adm-text)]">
                    <input
                      type="checkbox"
                      checked={onlyDamagedSkus}
                      onChange={(e) => setOnlyDamagedSkus(e.target.checked)}
                      className="h-3.5 w-3.5 accent-[#C81E1E]"
                    />
                    Chỉ hiện mẫu đang có hàng lỗi tại kho này
                  </label>
                ) : null}
              </div>
              <button
                type="button"
                data-testid="btn-rtv-add-line"
                onClick={handleAddRtvLine}
                className="rounded-full border border-[#C81E1E] bg-[var(--adm-surface)] px-3 py-1 text-[11px] font-semibold text-[#C81E1E] hover:bg-[#C81E1E] hover:text-white"
              >
                + Thêm dòng
              </button>
            </div>

            <div className="space-y-2">
              {rtvLines.map((line) => {
                const selectedSkuObj = uniqueSkus.find(
                  (s) => s.skuId === line.skuId,
                );
                const lineSkuOptions =
                  selectedSkuObj &&
                  !sortedRtvSkuOptions.some(
                    (s) => s.skuId === selectedSkuObj.skuId,
                  )
                    ? [selectedSkuObj, ...sortedRtvSkuOptions]
                    : sortedRtvSkuOptions;
                const currentDmg = damagedQtyBySkuAtRtvWh.get(line.skuId) ?? 0;
                return (
                  <div
                    key={line.rowId}
                    className="grid items-center gap-2 rounded-xl border border-[#C81E1E]/25 bg-[var(--adm-surface)] p-2.5 md:grid-cols-12"
                  >
                    <div className="space-y-1.5 md:col-span-6">
                      <SkuVisualCell
                        compact
                        skuId={line.skuId}
                        skuCode={selectedSkuObj?.skuCode}
                        skuLookupMap={skuLookupMap}
                        subtitleExtra={
                          currentDmg > 0 ? (
                            <span className="whitespace-nowrap rounded-full bg-[#FEF2F2] px-1.5 py-0 font-mono text-[10px] font-semibold text-[#C81E1E]">
                              Đang giữ lỗi: {currentDmg} sp
                            </span>
                          ) : null
                        }
                      />
                      <select
                        value={line.skuId || uniqueSkus[0]?.skuId || ''}
                        onChange={(e) => {
                          const nextSkuId = e.target.value;
                          const dmg =
                            damagedQtyBySkuAtRtvWh.get(nextSkuId) ?? 0;
                          setRtvLines((prev) =>
                            prev.map((r) =>
                              r.rowId === line.rowId
                                ? {
                                    ...r,
                                    skuId: nextSkuId,
                                    qty: dmg > 0 ? dmg : r.qty,
                                  }
                                : r,
                            ),
                          );
                        }}
                        className="w-full rounded-lg border border-[#C81E1E]/35 bg-[var(--adm-surface-subtle)] px-2.5 py-1.5"
                      >
                        {lineSkuOptions.map((s) => {
                          const display = formatHumanSkuDisplay(
                            s.skuId,
                            skuLookupMap,
                            s.skuCode,
                          );
                          const dmg = damagedQtyBySkuAtRtvWh.get(s.skuId) ?? 0;
                          return (
                            <option key={s.skuId} value={s.skuId}>
                              {dmg > 0 ? `[Hàng lỗi: ${dmg} sp] ` : ''}
                              {display.fullLabel}
                            </option>
                          );
                        })}
                      </select>
                    </div>

                    <div className="md:col-span-2">
                      <input
                        type="number"
                        min={1}
                        value={line.qty}
                        onChange={(e) =>
                          setRtvLines((prev) =>
                            prev.map((r) =>
                              r.rowId === line.rowId
                                ? {
                                    ...r,
                                    qty: Math.max(
                                      1,
                                      Number(e.target.value) || 1,
                                    ),
                                  }
                                : r,
                            ),
                          )
                        }
                        placeholder="SL trả"
                        className="w-full rounded-lg border border-[#C81E1E]/35 bg-[var(--adm-surface-subtle)] px-2.5 py-2 font-mono tabular-nums"
                      />
                    </div>

                    <div className="md:col-span-3">
                      <select
                        value={line.defectReasonCode}
                        onChange={(e) =>
                          setRtvLines((prev) =>
                            prev.map((r) =>
                              r.rowId === line.rowId
                                ? { ...r, defectReasonCode: e.target.value }
                                : r,
                            ),
                          )
                        }
                        className="w-full rounded-lg border border-[#C81E1E]/35 bg-[var(--adm-surface-subtle)] px-2.5 py-2"
                      >
                        {DEFECT_REASONS.filter((d) => d.value).map((d) => (
                          <option key={d.value} value={d.value}>
                            {d.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="text-right md:col-span-1">
                      <button
                        type="button"
                        disabled={rtvLines.length <= 1}
                        onClick={() =>
                          setRtvLines((prev) =>
                            prev.length <= 1
                              ? prev
                              : prev.filter((r) => r.rowId !== line.rowId),
                          )
                        }
                        className="rounded-lg border border-[#C81E1E]/35 px-2.5 py-1.5 text-[#C81E1E] disabled:opacity-35"
                      >
                        ×
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="grid gap-2 md:grid-cols-[1fr_auto]">
              <input
                type="text"
                value={rtvReason}
                onChange={(e) => setRtvReason(e.target.value)}
                className="rounded-xl border border-[#C81E1E]/35 bg-[var(--adm-surface)] px-3 py-2"
              />
              <button
                type="submit"
                disabled={busyKey === 'create-rtv'}
                className="rounded-full bg-[#C81E1E] px-5 py-2 font-semibold text-white"
              >
                Lưu phiếu trả xưởng ({rtvLines.length} dòng)
              </button>
            </div>
          </form>
        </AdminModalShell>

        <div className="mt-4 space-y-2.5">
          {rtvPag.paginatedItems.length === 0 ? (
            <p className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-5 text-center text-xs text-[var(--adm-text-muted)]">
              Chưa có phiếu trả hàng lỗi về xưởng nào.
            </p>
          ) : (
            rtvPag.paginatedItems.map((rtv) => (
              <div
                key={rtv.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3.5 text-xs"
              >
                <div className="min-w-0">
                  <p
                    title={`${rtv.rtvNumber} · ${rtv.supplierName ?? ''}`}
                    className="max-w-[360px] truncate font-mono font-semibold text-[var(--adm-text)]"
                  >
                    {rtv.rtvNumber} ·{' '}
                    <span className="text-[var(--adm-text-muted)]">
                      {rtv.supplierName}
                    </span>
                  </p>
                  <p className="mt-0.5 text-[11px] tabular-nums text-[var(--adm-text-muted)]">
                    Kho xuất:{' '}
                    {formatFriendlyWarehouseName(rtv.warehouseCode, warehouses)}{' '}
                    · SL trả: <strong>{rtv.totalReturnQty} sp</strong>
                    {showCostData && rtv.totalReturnValueVnd !== undefined
                      ? ` · Tiền trừ nợ: ${FORMAT_VND(rtv.totalReturnValueVnd)}`
                      : ''}
                    {rtv.debitNote
                      ? ` · Phiếu trừ nợ: ${rtv.debitNote.debitNoteNumber}`
                      : ''}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <span
                    className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] ${RTV_STATUS_STYLE[rtv.status]}`}
                  >
                    {RTV_STATUS_LABELS_VI[rtv.status] ?? rtv.status}
                  </span>
                  <button
                    type="button"
                    disabled={busyKey === `slip-${rtv.id}`}
                    onClick={() => void handleDownloadRtvSlip(rtv)}
                    className="shrink-0 whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--adm-text)]"
                  >
                    In phiếu kẹp bao hàng
                  </button>
                  {rtv.status === RtvStatus.DRAFT ? (
                    <button
                      type="button"
                      disabled={busyKey === `approve-${rtv.id}`}
                      onClick={() => void handleApproveRtv(rtv.id)}
                      className="shrink-0 whitespace-nowrap rounded-lg bg-[#1D4ED8] px-2.5 py-1 text-[11px] font-semibold text-white"
                    >
                      Duyệt phiếu trả
                    </button>
                  ) : null}
                  {rtv.status === RtvStatus.APPROVED ? (
                    <button
                      type="button"
                      disabled={busyKey === `ship-${rtv.id}`}
                      onClick={() => void handleShipRtv(rtv.id)}
                      className="shrink-0 whitespace-nowrap rounded-lg bg-[#C81E1E] px-2.5 py-1 text-[11px] font-semibold text-white"
                    >
                      Xác nhận đã gửi xưởng &amp; Trừ nợ
                    </button>
                  ) : null}
                </div>
              </div>
            ))
          )}
          <PaginationBar
            page={rtvPag.page}
            pageSize={rtvPag.pageSize}
            totalItems={rtvPag.totalItems}
            onPageChange={rtvPag.setPage}
            onPageSizeChange={rtvPag.setPageSize}
            pageSizeOptions={rtvPag.pageSizeOptions}
            itemLabel="phiếu trả xưởng"
            compact
            className="rounded-2xl border border-[var(--adm-border)]"
          />
          {debitNotes.length > 0 && showCostData ? (
            <div className="pt-2">
              <p className="text-[11px] font-semibold text-[var(--adm-text-muted)]">
                Các khoản đã trừ vào công nợ xưởng ({debitNotes.length})
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {debitNotesPag.paginatedItems.map((dn) => (
                  <span
                    key={dn.id}
                    className="whitespace-nowrap rounded-full border border-[#C81E1E]/35 bg-[#FEF2F2] px-2.5 py-1 font-mono text-[11px] tabular-nums text-[#C81E1E]"
                  >
                    {dn.debitNoteNumber} (-{FORMAT_VND(dn.amountVnd)})
                  </span>
                ))}
              </div>
              <PaginationBar
                page={debitNotesPag.page}
                pageSize={debitNotesPag.pageSize}
                totalItems={debitNotesPag.totalItems}
                onPageChange={debitNotesPag.setPage}
                onPageSizeChange={debitNotesPag.setPageSize}
                pageSizeOptions={debitNotesPag.pageSizeOptions}
                itemLabel="phiếu trừ nợ"
                compact
                className="mt-2 rounded-2xl border border-[var(--adm-border)]"
              />
            </div>
          ) : null}
        </div>
      </section>
      ) : null}
    </div>
  );
}
