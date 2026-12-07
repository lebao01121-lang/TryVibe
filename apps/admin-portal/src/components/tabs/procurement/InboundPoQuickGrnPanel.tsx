'use client';

import { useMemo, useState, type FormEvent } from 'react';
import {
  InboundMode,
  PurchaseOrderStatus,
  SupplierTaxType,
  type MoqPriceQuoteResponse,
  type PoRevisionDTO,
  type StockLevelAdminDto,
  type WarehouseDto,
} from '@atelier/contracts';
import {
  adminFetch,
  adminFetchBlob,
  extractList,
  triggerBlobDownload,
} from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  FORMAT_VND,
  INBOUND_MODE_BADGES,
  PO_STATUS_BADGES,
  SUPPLIER_TAX_TYPE_BADGES,
  formatDateTime,
  type ExtendedPurchaseOrder,
  type ExtendedSupplier,
} from './procurement-utils';

export interface InboundPoQuickGrnPanelProps {
  suppliers: readonly ExtendedSupplier[];
  purchaseOrders: readonly ExtendedPurchaseOrder[];
  warehouses: readonly WarehouseDto[];
  uniqueSkus: readonly StockLevelAdminDto[];
  showCostData: boolean;
  onRefresh: () => Promise<void>;
  onJumpToGrnForPo: (poId: string) => void;
}

interface PoDraftLine {
  rowId: string;
  skuId: string;
  skuCode: string;
  orderedQty: number;
  unitCostVnd: number;
  quoteHint?: string;
}

interface QuickGrnLine {
  rowId: string;
  skuId: string;
  skuCode: string;
  acceptedQty: number;
  rejectedDefectQty: number;
  unitCostVnd: number;
  batchCode: string;
  defectReasonCode: string;
}

function makePoLine(skuId = '', skuCode = '', orderedQty = 20, unitCostVnd = 0): PoDraftLine {
  return {
    rowId: `po-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    skuId,
    skuCode,
    orderedQty,
    unitCostVnd,
  };
}

function makeQuickLine(skuId = '', skuCode = '', acceptedQty = 10, unitCostVnd = 0): QuickGrnLine {
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return {
    rowId: `qgrn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    skuId,
    skuCode,
    acceptedQty,
    rejectedDefectQty: 0,
    unitCostVnd,
    batchCode: `LOT-QGRN-${ymd}-${(skuCode || 'SKU').slice(-6).toUpperCase()}`,
    defectReasonCode: '',
  };
}

export function InboundPoQuickGrnPanel({
  suppliers,
  purchaseOrders,
  warehouses,
  uniqueSkus,
  showCostData,
  onRefresh,
  onJumpToGrnForPo,
}: InboundPoQuickGrnPanelProps) {
  const [activeMode, setActiveMode] = useState<'NONE' | 'PLANNED_PO' | 'QUICK_GRN'>('NONE');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(
    null,
  );

  // Mode 1: Planned PO state
  const [poSupplierId, setPoSupplierId] = useState(suppliers[0]?.id ?? '');
  const [poWarehouseCode, setPoWarehouseCode] = useState(warehouses[0]?.code || 'CENTRAL_WH');
  const [poExpectedDate, setPoExpectedDate] = useState(() =>
    new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10),
  );
  const [poNote, setPoNote] = useState('Đặt bổ sung size chủ lực — gửi phiếu PDF qua nhóm Zalo xưởng.');
  const [poItems, setPoItems] = useState<PoDraftLine[]>([
    makePoLine(uniqueSkus[0]?.skuId ?? '', uniqueSkus[0]?.skuCode ?? '', 20, 0),
  ]);

  // Mode 2: Quick Direct GRN state
  const [qSupplierId, setQSupplierId] = useState(suppliers[0]?.id ?? '');
  const [qWarehouseCode, setQWarehouseCode] = useState(warehouses[0]?.code || 'CENTRAL_WH');
  const [qCarrierNote, setQCarrierNote] = useState('Lấy sỉ trực tiếp / Giao thẳng về kho');
  const [qCarrierPhotoUrl, setQCarrierPhotoUrl] = useState('');
  const [qDepositVnd, setQDepositVnd] = useState(0);
  const [qFreightVnd, setQFreightVnd] = useState(0);
  const [qPackagingVnd, setQPackagingVnd] = useState(0);
  const [qNote, setQNote] = useState('');
  const [qItems, setQItems] = useState<QuickGrnLine[]>([
    makeQuickLine(uniqueSkus[0]?.skuId ?? '', uniqueSkus[0]?.skuCode ?? '', 10, 480_000),
  ]);

  // Confirm PO Internal Modal (Zalo proof + Deposit + Carrier note)
  const [confirmingPo, setConfirmingPo] = useState<ExtendedPurchaseOrder | null>(null);
  const [confirmDeliveryDate, setConfirmDeliveryDate] = useState('');
  const [confirmZaloProofUrl, setConfirmZaloProofUrl] = useState('');
  const [confirmCarrierNote, setConfirmCarrierNote] = useState('');
  const [confirmDepositVnd, setConfirmDepositVnd] = useState(0);
  const [confirmNote, setConfirmNote] = useState('');

  // Internal Revision Drawer
  const [revisionPo, setRevisionPo] = useState<ExtendedPurchaseOrder | null>(null);
  const [revisions, setRevisions] = useState<PoRevisionDTO[]>([]);
  const [revReason, setRevReason] = useState('');
  const [revProofUrl, setRevProofUrl] = useState('');
  const [revDeliveryDate, setRevDeliveryDate] = useState('');
  const [revDepositVnd, setRevDepositVnd] = useState(0);

  const supplierMap = useMemo(() => {
    const map = new Map<string, ExtendedSupplier>();
    for (const s of suppliers) map.set(s.id, s);
    return map;
  }, [suppliers]);

  const effectivePoSupplierId = poSupplierId || suppliers[0]?.id || '';
  const effectiveQSupplierId = qSupplierId || suppliers[0]?.id || '';

  const lookupMoqPrice = async (
    supplierId: string,
    skuId: string,
    qty: number,
    onResolved: (quote: MoqPriceQuoteResponse) => void,
  ) => {
    if (!supplierId || !skuId) return;
    const res = await adminFetch<MoqPriceQuoteResponse>(
      `/api/v1/admin/procurement/suppliers/${encodeURIComponent(supplierId)}/moq-quote?skuId=${encodeURIComponent(skuId)}&qty=${Math.max(1, qty)}`,
    );
    if (res.ok && res.data) {
      onResolved(res.data);
    }
  };

  const handleCreatePlannedPo = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const supplierId = effectivePoSupplierId;
    const validLines = poItems.filter((it) => it.skuId && it.orderedQty > 0);
    if (!supplierId || validLines.length === 0) {
      setFeedback({ kind: 'error', message: 'Vui lòng chọn xưởng/NCC và ít nhất 1 SKU có số lượng > 0.' });
      return;
    }
    setBusyId('create-po');
    setFeedback(null);
    const res = await adminFetch<ExtendedPurchaseOrder>('/api/v1/admin/procurement/purchase-orders', {
      method: 'POST',
      body: JSON.stringify({
        supplierId,
        warehouseCode: poWarehouseCode,
        expectedDeliveryDate: poExpectedDate,
        note: poNote.trim() || undefined,
        items: validLines.map((it) => ({
          skuId: it.skuId,
          skuCode: it.skuCode || undefined,
          orderedQty: Math.max(1, Number(it.orderedQty)),
          unitCostVnd: Math.max(0, Number(it.unitCostVnd)),
        })),
      }),
    });
    setBusyId(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Không thể tạo Đơn Đặt Hàng (PO).' });
      return;
    }
    const msg = `Đã tạo ${res.data?.poNumber || 'PO mới'} (tự áp giá MOQ nếu để 0₫). Bạn có thể tải Phiếu Zalo PDF ngay.`;
    setFeedback({ kind: 'success', message: msg });
    emitPortalToast({ kind: 'success', message: msg });
    setActiveMode('NONE');
    await onRefresh();
  };

  const handleCreateQuickGrn = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const supplierId = effectiveQSupplierId;
    const validLines = qItems.filter((it) => it.skuId && it.acceptedQty + it.rejectedDefectQty > 0);
    if (!supplierId || validLines.length === 0) {
      setFeedback({ kind: 'error', message: 'Vui lòng chọn xưởng/NCC và ít nhất 1 SKU có số lượng nhập > 0.' });
      return;
    }
    setBusyId('quick-grn');
    setFeedback(null);
    const res = await adminFetch<{
      purchaseOrder: ExtendedPurchaseOrder;
      goodsReceipt: { grnNumber: string };
      payable: { id: string; balanceDueVnd?: number };
    }>('/api/v1/admin/procurement/quick-grn', {
      method: 'POST',
      body: JSON.stringify({
        supplierId,
        warehouseCode: qWarehouseCode,
        carrierTrackingNote: qCarrierNote.trim() || null,
        carrierReceiptPhotoUrl: qCarrierPhotoUrl.trim() || null,
        depositPaidVnd: Math.max(0, Number(qDepositVnd) || 0),
        freightCostVnd: Math.max(0, Number(qFreightVnd) || 0),
        packagingCostVnd: Math.max(0, Number(qPackagingVnd) || 0),
        note: qNote.trim() || undefined,
        items: validLines.map((it) => ({
          skuId: it.skuId,
          skuCode: it.skuCode || undefined,
          acceptedQty: Math.max(0, Number(it.acceptedQty) || 0),
          rejectedDefectQty: Math.max(0, Number(it.rejectedDefectQty) || 0),
          unitCostVnd: Math.max(0, Number(it.unitCostVnd) || 0),
          batchCode: it.batchCode.trim() || undefined,
          defectReasonCode: it.defectReasonCode.trim() || null,
        })),
      }),
    });
    setBusyId(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Nhập kho nhanh 1 bước (Quick GRN) thất bại.' });
      return;
    }
    const msg = `Nhập kho nhanh thành công! Tự động sinh ${res.data?.purchaseOrder.poNumber} (DIRECT_GRN) + ${res.data?.goodsReceipt.grnNumber} + Moving WAC/FIFO + Công nợ.`;
    setFeedback({ kind: 'success', message: msg });
    emitPortalToast({ kind: 'success', message: msg });
    setActiveMode('NONE');
    await onRefresh();
  };

  const handleDownloadZaloSheet = async (po: ExtendedPurchaseOrder) => {
    setBusyId(`zalo-${po.id}`);
    const res = await adminFetchBlob(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(po.id)}/zalo-sheet`,
    );
    setBusyId(null);
    if (!res.ok || !res.data) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Không thể kết xuất Phiếu Đặt Hàng Zalo PDF.' });
      return;
    }
    triggerBlobDownload(res.data, `${po.poNumber}-zalo-sheet.pdf`);
    emitPortalToast({
      kind: 'success',
      message: `Đã tải Phiếu Đặt Hàng ${po.poNumber} (Ma trận Màu x Size) — sẵn sàng gửi nhóm Zalo xưởng.`,
    });
  };

  const handleMarkSentZalo = async (po: ExtendedPurchaseOrder) => {
    setBusyId(`sent-${po.id}`);
    const res = await adminFetch(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(po.id)}/mark-sent-zalo`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    setBusyId(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Không thể cập nhật trạng thái PO_SENT_ZALO.' });
      return;
    }
    emitPortalToast({ kind: 'success', message: `Đã đánh dấu ${po.poNumber} là PO_SENT_ZALO (Đã gửi xưởng).` });
    await onRefresh();
  };

  const openConfirmModal = (po: ExtendedPurchaseOrder) => {
    setConfirmingPo(po);
    setConfirmDeliveryDate(po.confirmedDeliveryDate || po.expectedDeliveryDate || '');
    setConfirmZaloProofUrl(po.zaloConfirmProofUrl || '');
    setConfirmCarrierNote(po.carrierTrackingNote || '');
    setConfirmDepositVnd(po.depositPaidVnd ?? 0);
    setConfirmNote(po.supplierNote || 'Chủ xưởng đã chốt đơn qua Zalo');
  };

  const handleConfirmPoSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!confirmingPo) return;
    setBusyId(`confirm-${confirmingPo.id}`);
    const res = await adminFetch(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(confirmingPo.id)}/confirm`,
      {
        method: 'POST',
        body: JSON.stringify({
          confirmedDeliveryDate: confirmDeliveryDate || undefined,
          zaloConfirmProofUrl: confirmZaloProofUrl.trim() || null,
          carrierTrackingNote: confirmCarrierNote.trim() || null,
          depositPaidVnd: Math.max(0, Number(confirmDepositVnd) || 0),
          note: confirmNote.trim() || undefined,
        }),
      },
    );
    setBusyId(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Không thể chốt đơn nội bộ PO_CONFIRMED.' });
      return;
    }
    emitPortalToast({
      kind: 'success',
      message: `Đã chốt nội bộ ${confirmingPo.poNumber} → PO_CONFIRMED (sẵn sàng nhập kho GRN).`,
    });
    setConfirmingPo(null);
    await onRefresh();
  };

  const openRevisionDrawer = async (po: ExtendedPurchaseOrder) => {
    setRevisionPo(po);
    setRevReason('');
    setRevProofUrl('');
    setRevDeliveryDate(po.expectedDeliveryDate || '');
    setRevDepositVnd(po.depositPaidVnd ?? 0);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(po.id)}/revisions`,
    );
    if (res.ok) {
      setRevisions(extractList<PoRevisionDTO>(res.data, ['items', 'revisions']));
    } else {
      setRevisions([]);
    }
  };

  const handleSubmitInternalRevision = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!revisionPo || !revReason.trim()) return;
    setBusyId(`rev-${revisionPo.id}`);
    const res = await adminFetch(
      `/api/v1/admin/procurement/purchase-orders/${encodeURIComponent(revisionPo.id)}/internal-revision`,
      {
        method: 'POST',
        body: JSON.stringify({
          reason: revReason.trim(),
          proofUrl: revProofUrl.trim() || null,
          expectedDeliveryDate: revDeliveryDate || undefined,
          depositPaidVnd: Math.max(0, Number(revDepositVnd) || 0),
        }),
      },
    );
    setBusyId(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Không thể lưu điều chỉnh PO.' });
      return;
    }
    emitPortalToast({ kind: 'success', message: `Đã ghi nhận điều chỉnh ${revisionPo.poNumber} vào po_revisions.` });
    await openRevisionDrawer(revisionPo);
    await onRefresh();
  };

  const plannedTotalVnd = poItems.reduce((s, it) => s + it.orderedQty * it.unitCostVnd, 0);
  const quickTotalVnd = qItems.reduce((s, it) => s + it.acceptedQty * it.unitCostVnd, 0);

  const poPag = usePagination(purchaseOrders, {
    defaultPageSize: 15,
  });
  const revisionsPag = usePagination(revisions, {
    defaultPageSize: 10,
    resetDeps: [revisionPo?.id],
  });

  return (
    <div data-testid="inbound-po-quick-grn-panel" className="space-y-5">
      {/* Dual-Mode Action Bar */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              Internal-Led Inbound ERP · 2 Chế Độ Nhập Hàng Chủ Động
            </p>
            <h3 className="font-editorial mt-1 text-2xl text-[#1C1410]">
              Đơn Đặt Xưởng (Planned PO) &amp; Nhập Kho Nhanh 1 Bước (Quick GRN)
            </h3>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="toggle-planned-po-btn"
              onClick={() => setActiveMode(activeMode === 'PLANNED_PO' ? 'NONE' : 'PLANNED_PO')}
              className={`rounded-full px-4 py-2 text-xs font-semibold transition ${
                activeMode === 'PLANNED_PO'
                  ? 'bg-[#1C1410] text-[#EBCF8F]'
                  : 'border border-[#1C1410]/30 bg-[#FBF7EF] text-[#1C1410] hover:bg-[#F4EBDA]'
              }`}
            >
              + Đặt Xưởng Theo PO (Xuất PDF Zalo)
            </button>
            <button
              type="button"
              data-testid="toggle-quick-grn-btn"
              onClick={() => setActiveMode(activeMode === 'QUICK_GRN' ? 'NONE' : 'QUICK_GRN')}
              className={`rounded-full px-4 py-2 text-xs font-semibold transition ${
                activeMode === 'QUICK_GRN'
                  ? 'bg-[#2E6B47] text-white'
                  : 'border border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32] hover:bg-[#DDF5E8]'
              }`}
            >
              ⚡ Nhập Kho Nhanh 1 Bước (Quick Direct GRN)
            </button>
          </div>
        </div>

        {feedback ? (
          <p
            role="status"
            className={`mt-4 rounded-2xl border px-4 py-2.5 text-xs ${
              feedback.kind === 'success'
                ? 'border-[#2E6B47]/35 bg-[#F2FBF6] text-[#1E4B32]'
                : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
            }`}
          >
            {feedback.message}
          </p>
        ) : null}

        {/* MODE 1: PLANNED PO BUILDER */}
        {activeMode === 'PLANNED_PO' ? (
          <form
            onSubmit={(e) => void handleCreatePlannedPo(e)}
            className="mt-5 space-y-4 rounded-2xl border border-[#B08A4A]/35 bg-[#FBF7EF]/70 p-4"
          >
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold text-[#1C1410]">
                Chế độ 1 — Lập Đơn Đặt Xưởng (Planned PO · Tự tra giá bậc MOQ)
              </h4>
              <span className="text-xs text-[#7A6A5B]">
                Để đơn giá = 0₫ hoặc bấm &ldquo;Tra giá MOQ&rdquo; để tự động lấy từ bảng giá xưởng
              </span>
            </div>

            <div className="grid gap-3 md:grid-cols-3">
              <label className="text-xs text-[#5C4B41]">
                Xưởng / Nhà cung cấp
                <select
                  value={effectivePoSupplierId}
                  onChange={(e) => setPoSupplierId(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs text-[#1C1410]"
                >
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.code} · {s.name} (
                      {s.supplierTaxType === SupplierTaxType.VAT_ENTERPRISE ? 'DN VAT' : 'Xưởng / Hộ KD'})
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs text-[#5C4B41]">
                Kho nhận hàng
                <select
                  value={poWarehouseCode}
                  onChange={(e) => setPoWarehouseCode(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs text-[#1C1410]"
                >
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.code}>
                      {w.code} — {w.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs text-[#5C4B41]">
                Ngày hẹn giao dự kiến
                <input
                  type="date"
                  value={poExpectedDate}
                  onChange={(e) => setPoExpectedDate(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs text-[#1C1410]"
                />
              </label>
            </div>

            <label className="block text-xs text-[#5C4B41]">
              Ghi chú gửi xưởng trên Phiếu Zalo PDF
              <input
                type="text"
                value={poNote}
                onChange={(e) => setPoNote(e.target.value)}
                placeholder="VD: Gửi mẫu vải duyệt trước khi cắt hàng loạt..."
                className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs text-[#1C1410]"
              />
            </label>

            <div className="space-y-2">
              {poItems.map((line, idx) => (
                <div
                  key={line.rowId}
                  className="grid items-center gap-2 rounded-xl border border-[#B08A4A]/25 bg-white p-2.5 md:grid-cols-12"
                >
                  <select
                    value={line.skuId}
                    onChange={(e) => {
                      const sku = uniqueSkus.find((s) => s.skuId === e.target.value);
                      setPoItems((prev) =>
                        prev.map((row) =>
                          row.rowId === line.rowId
                            ? { ...row, skuId: e.target.value, skuCode: sku?.skuCode ?? '' }
                            : row,
                        ),
                      );
                    }}
                    className="rounded-lg border border-[#B08A4A]/30 px-2.5 py-1.5 text-xs md:col-span-5"
                  >
                    {uniqueSkus.map((s) => (
                      <option key={s.skuId} value={s.skuId}>
                        {s.skuCode} · Tồn: {s.availableQty}
                      </option>
                    ))}
                  </select>

                  <input
                    type="number"
                    min={1}
                    value={line.orderedQty}
                    onChange={(e) =>
                      setPoItems((prev) =>
                        prev.map((row) =>
                          row.rowId === line.rowId
                            ? { ...row, orderedQty: Math.max(1, Number(e.target.value) || 1) }
                            : row,
                        ),
                      )
                    }
                    className="rounded-lg border border-[#B08A4A]/30 px-2.5 py-1.5 text-xs md:col-span-2"
                    placeholder="SL đặt"
                  />

                  <input
                    type="number"
                    min={0}
                    value={line.unitCostVnd}
                    onChange={(e) =>
                      setPoItems((prev) =>
                        prev.map((row) =>
                          row.rowId === line.rowId
                            ? { ...row, unitCostVnd: Math.max(0, Number(e.target.value) || 0) }
                            : row,
                        ),
                      )
                    }
                    className="rounded-lg border border-[#B08A4A]/30 px-2.5 py-1.5 text-xs md:col-span-2"
                    placeholder="Đơn giá (0 = MOQ)"
                  />

                  <button
                    type="button"
                    onClick={() =>
                      void lookupMoqPrice(effectivePoSupplierId, line.skuId, line.orderedQty, (q) => {
                        setPoItems((prev) =>
                          prev.map((row) =>
                            row.rowId === line.rowId
                              ? {
                                  ...row,
                                  unitCostVnd: q.unitCostVnd,
                                  quoteHint: `${q.source}${q.matchedTierMinQty ? ` >=${q.matchedTierMinQty}` : ''}`,
                                }
                              : row,
                          ),
                        );
                      })
                    }
                    className="rounded-lg border border-[#B08A4A]/45 bg-[#FFF8EB] px-2 py-1.5 text-[11px] font-medium text-[#8A5A12] hover:bg-[#F4EBDA] md:col-span-2"
                  >
                    {line.quoteHint ? `MOQ: ${line.quoteHint}` : 'Tra giá MOQ'}
                  </button>

                  {poItems.length > 1 ? (
                    <button
                      type="button"
                      onClick={() => setPoItems((prev) => prev.filter((r) => r.rowId !== line.rowId))}
                      className="text-xs text-[#8B2E2E] hover:underline md:col-span-1"
                    >
                      Xóa #{idx + 1}
                    </button>
                  ) : null}
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <button
                type="button"
                onClick={() =>
                  setPoItems((prev) => [
                    ...prev,
                    makePoLine(uniqueSkus[0]?.skuId ?? '', uniqueSkus[0]?.skuCode ?? '', 20, 0),
                  ])
                }
                className="rounded-full border border-[#B08A4A]/45 bg-white px-3 py-1.5 text-xs text-[#1C1410]"
              >
                + Thêm dòng SKU
              </button>

              <div className="flex items-center gap-3">
                {showCostData ? (
                  <span className="text-xs font-semibold text-[#1C1410]">
                    Tạm tính: <span className="font-mono text-[#8A672C]">{FORMAT_VND(plannedTotalVnd)}</span>
                  </span>
                ) : null}
                <button
                  type="submit"
                  disabled={busyId === 'create-po'}
                  className="rounded-full bg-[#1C1410] px-5 py-2 text-xs font-semibold text-[#EBCF8F] hover:bg-[#2F231C] disabled:opacity-50"
                >
                  {busyId === 'create-po' ? 'Đang tạo PO...' : 'Lưu Đơn Đặt Xưởng (PO)'}
                </button>
              </div>
            </div>
          </form>
        ) : null}

        {/* MODE 2: QUICK DIRECT GRN (1-STEP WHOLESALE INBOUND) */}
        {activeMode === 'QUICK_GRN' ? (
          <form
            onSubmit={(e) => void handleCreateQuickGrn(e)}
            data-testid="quick-direct-grn-form"
            className="mt-5 space-y-4 rounded-2xl border border-[#2E6B47]/40 bg-[#F2FBF6]/75 p-4"
          >
            <div>
              <h4 className="text-sm font-semibold text-[#1E4B32]">
                Chế độ 2 — Nhập Sỉ Lấy Ngay 1 Bước (Quick Direct GRN)
              </h4>
              <p className="mt-0.5 text-xs text-[#3C664C]">
                Dành cho hàng chợ sỉ / phụ kiện giao thẳng không cần tạo PO trước. 1 Transaction tự sinh ngầm PO (DIRECT_GRN · COMPLETED) + GRN + Moving WAC + FIFO Cost Lot + Công nợ AP.
              </p>
            </div>

            <div className="grid gap-3 md:grid-cols-4">
              <label className="text-xs text-[#1E4B32]">
                Xưởng / Đầu mối sỉ
                <select
                  value={effectiveQSupplierId}
                  onChange={(e) => setQSupplierId(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#2E6B47]/35 bg-white px-3 py-2 text-xs text-[#1C1410]"
                >
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.code} · {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs text-[#1E4B32]">
                Kho nhận hàng
                <select
                  value={qWarehouseCode}
                  onChange={(e) => setQWarehouseCode(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#2E6B47]/35 bg-white px-3 py-2 text-xs text-[#1C1410]"
                >
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.code}>
                      {w.code} — {w.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs text-[#1E4B32]">
                Ghi chú chành xe / Ship
                <input
                  type="text"
                  value={qCarrierNote}
                  onChange={(e) => setQCarrierNote(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#2E6B47]/35 bg-white px-3 py-2 text-xs"
                />
              </label>
              <label className="text-xs text-[#1E4B32]">
                Ảnh biên nhận giao hàng (URL)
                <input
                  type="text"
                  value={qCarrierPhotoUrl}
                  onChange={(e) => setQCarrierPhotoUrl(e.target.value)}
                  placeholder="https://... (tùy chọn)"
                  className="mt-1 w-full rounded-xl border border-[#2E6B47]/35 bg-white px-3 py-2 text-xs"
                />
              </label>
            </div>

            <div className="grid gap-3 md:grid-cols-4">
              <label className="text-xs text-[#1E4B32]">
                Tiền đã đặt cọc trước (VND)
                <input
                  type="number"
                  min={0}
                  value={qDepositVnd}
                  onChange={(e) => setQDepositVnd(Math.max(0, Number(e.target.value) || 0))}
                  className="mt-1 w-full rounded-xl border border-[#2E6B47]/35 bg-white px-3 py-2 text-xs"
                />
              </label>
              <label className="text-xs text-[#1E4B32]">
                Phí vận chuyển Landed Cost (VND)
                <input
                  type="number"
                  min={0}
                  value={qFreightVnd}
                  onChange={(e) => setQFreightVnd(Math.max(0, Number(e.target.value) || 0))}
                  className="mt-1 w-full rounded-xl border border-[#2E6B47]/35 bg-white px-3 py-2 text-xs"
                />
              </label>
              <label className="text-xs text-[#1E4B32]">
                Phí đóng gói / Khác (VND)
                <input
                  type="number"
                  min={0}
                  value={qPackagingVnd}
                  onChange={(e) => setQPackagingVnd(Math.max(0, Number(e.target.value) || 0))}
                  className="mt-1 w-full rounded-xl border border-[#2E6B47]/35 bg-white px-3 py-2 text-xs"
                />
              </label>
              <label className="text-xs text-[#1E4B32]">
                Ghi chú lô hàng
                <input
                  type="text"
                  value={qNote}
                  onChange={(e) => setQNote(e.target.value)}
                  placeholder="VD: Lấy sỉ đợt 1 tháng 12"
                  className="mt-1 w-full rounded-xl border border-[#2E6B47]/35 bg-white px-3 py-2 text-xs"
                />
              </label>
            </div>

            <div className="space-y-2">
              {qItems.map((line) => (
                <div
                  key={line.rowId}
                  className="grid items-center gap-2 rounded-xl border border-[#2E6B47]/25 bg-white p-2.5 md:grid-cols-12"
                >
                  <select
                    value={line.skuId}
                    onChange={(e) => {
                      const sku = uniqueSkus.find((s) => s.skuId === e.target.value);
                      setQItems((prev) =>
                        prev.map((row) =>
                          row.rowId === line.rowId
                            ? { ...row, skuId: e.target.value, skuCode: sku?.skuCode ?? '' }
                            : row,
                        ),
                      );
                    }}
                    className="rounded-lg border border-[#2E6B47]/30 px-2 py-1.5 text-xs md:col-span-4"
                  >
                    {uniqueSkus.map((s) => (
                      <option key={s.skuId} value={s.skuId}>
                        {s.skuCode}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    min={0}
                    value={line.acceptedQty}
                    onChange={(e) =>
                      setQItems((prev) =>
                        prev.map((r) =>
                          r.rowId === line.rowId
                            ? { ...r, acceptedQty: Math.max(0, Number(e.target.value) || 0) }
                            : r,
                        ),
                      )
                    }
                    className="rounded-lg border border-[#2E6B47]/30 px-2 py-1.5 text-xs md:col-span-2"
                    placeholder="SL Đạt"
                  />
                  <input
                    type="number"
                    min={0}
                    value={line.rejectedDefectQty}
                    onChange={(e) =>
                      setQItems((prev) =>
                        prev.map((r) =>
                          r.rowId === line.rowId
                            ? { ...r, rejectedDefectQty: Math.max(0, Number(e.target.value) || 0) }
                            : r,
                        ),
                      )
                    }
                    className="rounded-lg border border-[#8B2E2E]/30 px-2 py-1.5 text-xs md:col-span-2"
                    placeholder="SL Lỗi"
                  />
                  <input
                    type="number"
                    min={0}
                    value={line.unitCostVnd}
                    onChange={(e) =>
                      setQItems((prev) =>
                        prev.map((r) =>
                          r.rowId === line.rowId
                            ? { ...r, unitCostVnd: Math.max(0, Number(e.target.value) || 0) }
                            : r,
                        ),
                      )
                    }
                    className="rounded-lg border border-[#2E6B47]/30 px-2 py-1.5 text-xs md:col-span-2"
                    placeholder="Đơn giá nhập"
                  />
                  <input
                    type="text"
                    value={line.batchCode}
                    onChange={(e) =>
                      setQItems((prev) =>
                        prev.map((r) => (r.rowId === line.rowId ? { ...r, batchCode: e.target.value } : r)),
                      )
                    }
                    className="rounded-lg border border-[#2E6B47]/30 px-2 py-1.5 text-xs md:col-span-2"
                    placeholder="Mã lô"
                  />
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <button
                type="button"
                onClick={() =>
                  setQItems((prev) => [
                    ...prev,
                    makeQuickLine(uniqueSkus[0]?.skuId ?? '', uniqueSkus[0]?.skuCode ?? '', 10, 480_000),
                  ])
                }
                className="rounded-full border border-[#2E6B47]/45 bg-white px-3 py-1.5 text-xs text-[#1E4B32]"
              >
                + Thêm SKU nhập ngay
              </button>
              <div className="flex items-center gap-3">
                {showCostData ? (
                  <span className="text-xs font-semibold text-[#1E4B32]">
                    Giá trị hàng đạt: <span className="font-mono">{FORMAT_VND(quickTotalVnd)}</span>
                  </span>
                ) : null}
                <button
                  type="submit"
                  disabled={busyId === 'quick-grn'}
                  className="rounded-full bg-[#2E6B47] px-5 py-2 text-xs font-semibold text-white hover:bg-[#235437] disabled:opacity-50"
                >
                  {busyId === 'quick-grn' ? 'Đang nhập kho...' : 'Chốt Nhập Kho Ngay (Quick GRN)'}
                </button>
              </div>
            </div>
          </form>
        ) : null}
      </section>

      {/* Purchase Orders List Table */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-5">
        <h4 className="text-sm font-semibold text-[#1C1410]">
          Danh sách Đơn Đặt Hàng &amp; Nhập Thẳng ({purchaseOrders.length})
        </h4>
        <div className="mt-3 w-full overflow-x-auto">
          <table className="w-full min-w-[860px] text-left text-xs">
            <thead>
              <tr className="border-b border-[#B08A4A]/25 text-[11px] uppercase tracking-wider text-[#7A6A5B]">
                <th className="py-2 pr-3">Mã PO / Chế độ</th>
                <th className="py-2 pr-3">Xưởng / Pháp lý</th>
                <th className="py-2 pr-3">Trạng thái</th>
                <th className="py-2 pr-3">SL Đặt / Đã nhận</th>
                {showCostData ? <th className="py-2 pr-3">Tổng tiền / Cọc</th> : null}
                <th className="py-2 pr-3">Hẹn giao</th>
                <th className="py-2 text-right">Thao tác nội bộ</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#B08A4A]/15">
              {poPag.paginatedItems.length === 0 ? (
                <tr>
                  <td
                    colSpan={showCostData ? 7 : 6}
                    className="py-8 text-center text-xs text-[#7A6A5B]"
                  >
                    Chưa có đơn đặt hàng hoặc phiếu nhập thẳng nào.
                  </td>
                </tr>
              ) : (
                poPag.paginatedItems.map((po) => {
                  const sup = supplierMap.get(po.supplierId);
                  const taxType = po.supplierTaxType ?? sup?.supplierTaxType ?? SupplierTaxType.HOUSEHOLD_WORKSHOP;
                  const mode = po.inboundMode ?? InboundMode.PLANNED_PO;
                  const supplierLabel = po.supplierName || sup?.name || po.supplierId;
                  const badge = PO_STATUS_BADGES[po.status] ?? {
                    label: po.status,
                    cls: 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#1C1410]',
                  };
                  const canSendZalo = [
                    PurchaseOrderStatus.NHAP_AI,
                    PurchaseOrderStatus.PO_DRAFT,
                    PurchaseOrderStatus.CHO_NCC_XAC_NHAN,
                  ].includes(po.status as never);
                  const canConfirm = [
                    PurchaseOrderStatus.PO_DRAFT,
                    PurchaseOrderStatus.PO_SENT_ZALO,
                    PurchaseOrderStatus.CHO_NCC_XAC_NHAN,
                    PurchaseOrderStatus.NEGOTIATING,
                  ].includes(po.status as never);
                  const canGrn = [
                    PurchaseOrderStatus.PO_CONFIRMED,
                    PurchaseOrderStatus.NCC_DA_XAC_NHAN,
                    PurchaseOrderStatus.PARTIALLY_SHIPPED,
                    PurchaseOrderStatus.IN_TRANSIT,
                    PurchaseOrderStatus.PARTIAL_GRN,
                    PurchaseOrderStatus.HOAN_TAT_MOT_PHAN,
                  ].includes(po.status as never);

                  return (
                    <tr key={po.id} className="hover:bg-[#FBF7EF]/50">
                      <td className="whitespace-nowrap py-3 pr-3 tabular-nums">
                        <p className="font-mono font-semibold text-[#1C1410]">
                          {po.poNumber} <span className="text-[10px] text-[#7A6A5B]">v{po.revisionNo ?? 1}</span>
                        </p>
                        <span
                          className={`mt-1 inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] ${INBOUND_MODE_BADGES[mode].cls}`}
                        >
                          {INBOUND_MODE_BADGES[mode].label}
                        </span>
                      </td>
                      <td className="py-3 pr-3">
                        <p
                          title={supplierLabel}
                          className="max-w-[200px] truncate font-medium text-[#1C1410]"
                        >
                          {supplierLabel}
                        </p>
                        <span
                          className={`mt-1 inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] ${SUPPLIER_TAX_TYPE_BADGES[taxType].cls}`}
                        >
                          {SUPPLIER_TAX_TYPE_BADGES[taxType].shortLabel}
                        </span>
                      </td>
                      <td className="whitespace-nowrap py-3 pr-3">
                        <span className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] ${badge.cls}`}>
                          {badge.label}
                        </span>
                      </td>
                      <td className="whitespace-nowrap py-3 pr-3 font-mono tabular-nums">
                        {po.totalReceivedQty} / {po.totalOrderedQty}
                      </td>
                      {showCostData ? (
                        <td className="whitespace-nowrap py-3 pr-3 font-mono tabular-nums">
                          <p className="font-semibold text-[#1C1410]">{FORMAT_VND(po.totalCostVnd ?? 0)}</p>
                          {(po.depositPaidVnd ?? 0) > 0 ? (
                            <p className="text-[10px] text-[#2E6B47]">
                              Cọc: {FORMAT_VND(po.depositPaidVnd ?? 0)}
                            </p>
                          ) : null}
                        </td>
                      ) : null}
                      <td className="whitespace-nowrap py-3 pr-3 font-mono tabular-nums text-[#5C4B41]">
                        {po.confirmedDeliveryDate || po.expectedDeliveryDate}
                      </td>
                      <td className="whitespace-nowrap py-3 text-right">
                        <div className="inline-flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                          <button
                            type="button"
                            disabled={busyId === `zalo-${po.id}`}
                            onClick={() => void handleDownloadZaloSheet(po)}
                            className="shrink-0 whitespace-nowrap rounded-lg border border-[#B08A4A]/45 bg-[#FFF8EB] px-2.5 py-1 text-[11px] font-medium text-[#8A5A12] hover:bg-[#F4EBDA]"
                          >
                            📄 PDF Zalo
                          </button>
                          {canSendZalo ? (
                            <button
                              type="button"
                              disabled={busyId === `sent-${po.id}`}
                              onClick={() => void handleMarkSentZalo(po)}
                              className="shrink-0 whitespace-nowrap rounded-lg border border-[#D9822B]/45 bg-[#FFF6E5] px-2.5 py-1 text-[11px] font-medium text-[#9A5B13]"
                            >
                              Đã gửi Zalo
                            </button>
                          ) : null}
                          {canConfirm ? (
                            <button
                              type="button"
                              onClick={() => openConfirmModal(po)}
                              className="shrink-0 whitespace-nowrap rounded-lg bg-[#1C1410] px-2.5 py-1 text-[11px] font-semibold text-[#EBCF8F]"
                            >
                              ✓ Chốt đơn
                            </button>
                          ) : null}
                          {canGrn ? (
                            <button
                              type="button"
                              onClick={() => onJumpToGrnForPo(po.id)}
                              className="shrink-0 whitespace-nowrap rounded-lg bg-[#2E6B47] px-2.5 py-1 text-[11px] font-semibold text-white"
                            >
                              Nhập kho GRN →
                            </button>
                          ) : null}
                          <button
                            type="button"
                            onClick={() => void openRevisionDrawer(po)}
                            className="shrink-0 whitespace-nowrap rounded-lg border border-[#7A6A5B]/35 bg-white px-2 py-1 text-[11px] text-[#5C4B41]"
                          >
                            Sửa / Lịch sử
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
          page={poPag.page}
          pageSize={poPag.pageSize}
          totalItems={poPag.totalItems}
          onPageChange={poPag.setPage}
          onPageSizeChange={poPag.setPageSize}
          pageSizeOptions={poPag.pageSizeOptions}
          itemLabel="đơn PO"
          className="mt-3 rounded-2xl border border-[#B08A4A]/20"
        />
      </section>

      {/* Confirm PO Internal Modal (Zalo Proof + Deposit) */}
      {confirmingPo ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4">
          <form
            onSubmit={(e) => void handleConfirmPoSubmit(e)}
            className="w-full max-w-lg space-y-4 rounded-3xl border border-[#B08A4A]/40 bg-white p-6 shadow-xl"
          >
            <h4 className="font-editorial text-xl text-[#1C1410]">
              Chốt Đơn Nội Bộ (PO_CONFIRMED) · {confirmingPo.poNumber}
            </h4>
            <p className="text-xs text-[#7A6A5B]">
              Lưu ngày giao xưởng hẹn trên Zalo, ảnh chụp màn hình chốt đơn và số tiền đặt cọc (sẽ tự động khấu trừ vào công nợ AP khi nhập kho).
            </p>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="text-xs text-[#5C4B41]">
                Ngày xưởng hẹn giao
                <input
                  type="date"
                  value={confirmDeliveryDate}
                  onChange={(e) => setConfirmDeliveryDate(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 text-xs"
                />
              </label>
              <label className="text-xs text-[#5C4B41]">
                Tiền đặt cọc đã chuyển (VND)
                <input
                  type="number"
                  min={0}
                  value={confirmDepositVnd}
                  onChange={(e) => setConfirmDepositVnd(Math.max(0, Number(e.target.value) || 0))}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 text-xs"
                />
              </label>
            </div>
            <label className="block text-xs text-[#5C4B41]">
              Link ảnh chụp tin nhắn Zalo xưởng chốt đơn (tùy chọn)
              <input
                type="text"
                value={confirmZaloProofUrl}
                onChange={(e) => setConfirmZaloProofUrl(e.target.value)}
                placeholder="https://... (ảnh chụp Zalo xác nhận)"
                className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 text-xs"
              />
            </label>
            <label className="block text-xs text-[#5C4B41]">
              Ghi chú vận chuyển / Chành xe
              <input
                type="text"
                value={confirmCarrierNote}
                onChange={(e) => setConfirmCarrierNote(e.target.value)}
                placeholder="VD: Chành xe Phương Trang / Grab giao thẳng kho HN"
                className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 text-xs"
              />
            </label>
            <label className="block text-xs text-[#5C4B41]">
              Ghi chú chốt đơn
              <input
                type="text"
                value={confirmNote}
                onChange={(e) => setConfirmNote(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 text-xs"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmingPo(null)}
                className="rounded-full border border-[#B08A4A]/35 px-4 py-2 text-xs"
              >
                Đóng
              </button>
              <button
                type="submit"
                disabled={busyId === `confirm-${confirmingPo.id}`}
                className="rounded-full bg-[#1C1410] px-5 py-2 text-xs font-semibold text-[#EBCF8F]"
              >
                Xác nhận chốt PO_CONFIRMED
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* Internal Revision Drawer */}
      {revisionPo ? (
        <div className="fixed inset-0 z-50 flex items-center justify-end bg-black/40">
          <div className="h-full w-full max-w-lg overflow-y-auto bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#B08A4A]/25 pb-3">
              <h4 className="font-editorial text-xl text-[#1C1410]">
                Điều chỉnh &amp; Lịch sử {revisionPo.poNumber}
              </h4>
              <button
                type="button"
                onClick={() => setRevisionPo(null)}
                className="rounded-full border border-[#B08A4A]/35 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            <form onSubmit={(e) => void handleSubmitInternalRevision(e)} className="mt-4 space-y-3 rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-4">
              <p className="text-xs font-semibold text-[#1C1410]">Ghi nhận điều chỉnh mới (lưu before/after vào po_revisions)</p>
              <input
                type="date"
                value={revDeliveryDate}
                onChange={(e) => setRevDeliveryDate(e.target.value)}
                className="w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs"
              />
              <input
                type="number"
                min={0}
                value={revDepositVnd}
                onChange={(e) => setRevDepositVnd(Math.max(0, Number(e.target.value) || 0))}
                placeholder="Tiền đặt cọc (VND)"
                className="w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs"
              />
              <input
                type="text"
                required
                value={revReason}
                onChange={(e) => setRevReason(e.target.value)}
                placeholder="Lý do điều chỉnh (VD: Xưởng báo lùi lịch giao 2 ngày qua Zalo)"
                className="w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs"
              />
              <input
                type="text"
                value={revProofUrl}
                onChange={(e) => setRevProofUrl(e.target.value)}
                placeholder="Link ảnh bằng chứng Zalo (tùy chọn)"
                className="w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs"
              />
              <button
                type="submit"
                disabled={busyId === `rev-${revisionPo.id}`}
                className="rounded-full bg-[#1C1410] px-4 py-2 text-xs font-semibold text-[#EBCF8F]"
              >
                Lưu điều chỉnh vào po_revisions
              </button>
            </form>

            <div className="mt-5 space-y-2.5">
              <p className="text-xs font-semibold text-[#7A6A5B]">Lịch sử thay đổi ({revisions.length})</p>
              {revisionsPag.paginatedItems.map((rev) => (
                <div key={rev.id} className="rounded-xl border border-[#B08A4A]/25 bg-white p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="whitespace-nowrap font-mono font-semibold tabular-nums">
                      Rev #{rev.revisionNo}
                    </span>
                    <span className="whitespace-nowrap font-mono text-[11px] tabular-nums text-[#7A6A5B]">
                      {formatDateTime(rev.createdAt)}
                    </span>
                  </div>
                  <p className="mt-1 text-[#1C1410]">{rev.reason}</p>
                </div>
              ))}
              <PaginationBar
                page={revisionsPag.page}
                pageSize={revisionsPag.pageSize}
                totalItems={revisionsPag.totalItems}
                onPageChange={revisionsPag.setPage}
                onPageSizeChange={revisionsPag.setPageSize}
                pageSizeOptions={revisionsPag.pageSizeOptions}
                itemLabel="điều chỉnh"
                compact
                className="rounded-xl border border-[#B08A4A]/20"
              />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
