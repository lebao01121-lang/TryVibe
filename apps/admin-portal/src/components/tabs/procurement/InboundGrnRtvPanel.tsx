'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  PurchaseOrderStatus,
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
  triggerBlobDownload,
} from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  FORMAT_VND,
  RTV_STATUS_STYLE,
  formatDateTime,
  type ExtendedPurchaseOrder,
  type ExtendedSupplier,
} from './procurement-utils';

export interface InboundGrnRtvPanelProps {
  suppliers: readonly ExtendedSupplier[];
  purchaseOrders: readonly ExtendedPurchaseOrder[];
  goodsReceipts: readonly GoodsReceiptDTO[];
  warehouses: readonly WarehouseDto[];
  uniqueSkus: readonly StockLevelAdminDto[];
  preselectedPoId?: string;
  showCostData: boolean;
  onRefresh: () => Promise<void>;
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
  preselectedPoId,
  showCostData,
  onRefresh,
}: InboundGrnRtvPanelProps) {
  const [rtvs, setRtvs] = useState<ReturnToVendorDTO[]>([]);
  const [debitNotes, setDebitNotes] = useState<SupplierDebitNoteDTO[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(
    null,
  );

  // GRN state
  const [selectedPoId, setSelectedPoId] = useState(preselectedPoId || '');
  const [carrierReceiptPhotoUrl, setCarrierReceiptPhotoUrl] = useState('');
  const [grnNote, setGrnNote] = useState('');
  const [freightCostVnd, setFreightCostVnd] = useState(0);
  const [importDutyVnd, setImportDutyVnd] = useState(0);
  const [packagingCostVnd, setPackagingCostVnd] = useState(0);
  const [grnLines, setGrnLines] = useState<GrnLineDraft[]>([]);

  // RTV form state
  const [showRtvForm, setShowRtvForm] = useState(false);
  const [rtvSupplierId, setRtvSupplierId] = useState(suppliers[0]?.id ?? '');
  const [rtvGrnId, setRtvGrnId] = useState('');
  const [rtvWarehouseCode, setRtvWarehouseCode] = useState(warehouses[0]?.code || 'CENTRAL_WH');
  const [rtvSkuId, setRtvSkuId] = useState(uniqueSkus[0]?.skuId ?? '');
  const [rtvQty, setRtvQty] = useState(1);
  const [rtvDefectCode, setRtvDefectCode] = useState('STITCH_DEFECT');
  const [rtvReason, setRtvReason] = useState(
    'Xuất trả hàng lỗi QC về xưởng và tự động tạo Debit Note cấn trừ công nợ',
  );

  const loadRtvData = useCallback(async () => {
    const [rtvRes, dnRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/procurement/rtvs'),
      adminFetch<unknown>('/api/v1/admin/procurement/debit-notes'),
    ]);
    if (rtvRes.ok) {
      setRtvs(extractList<ReturnToVendorDTO>(rtvRes.data, ['items', 'rtvs']));
    }
    if (dnRes.ok) {
      setDebitNotes(extractList<SupplierDebitNoteDTO>(dnRes.data, ['items', 'debitNotes']));
    }
  }, []);

  useEffect(() => {
    void loadRtvData();
  }, [loadRtvData]);

  useEffect(() => {
    if (preselectedPoId) setSelectedPoId(preselectedPoId);
  }, [preselectedPoId]);

  const receivablePos = useMemo(
    () =>
      purchaseOrders.filter((p) =>
        [
          PurchaseOrderStatus.PO_CONFIRMED,
          PurchaseOrderStatus.NCC_DA_XAC_NHAN,
          PurchaseOrderStatus.PARTIALLY_SHIPPED,
          PurchaseOrderStatus.IN_TRANSIT,
          PurchaseOrderStatus.PARTIAL_GRN,
          PurchaseOrderStatus.HOAN_TAT_MOT_PHAN,
        ].includes(p.status as never),
      ),
    [purchaseOrders],
  );

  const activePo = useMemo(
    () => receivablePos.find((p) => p.id === selectedPoId) ?? receivablePos[0] ?? null,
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

  const handleCreateGrn = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!activePo) return;
    const validLines = grnLines.filter((l) => l.receivedQty > 0);
    if (validLines.length === 0) {
      setFeedback({ kind: 'error', message: 'Cần nhập ít nhất 1 dòng SKU có số lượng thực nhận > 0.' });
      return;
    }
    setBusyKey('create-grn');
    setFeedback(null);
    const res = await adminFetch<GoodsReceiptDTO>('/api/v1/admin/procurement/goods-receipts', {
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
    });
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Không thể lập phiếu nhập kho GRN.' });
      return;
    }
    const msg = `Đã nhập kho ${res.data?.grnNumber || 'GRN'} (cập nhật tồn kho, Moving WAC, FIFO Lot & tự khấu trừ tiền cọc).`;
    setFeedback({ kind: 'success', message: msg });
    emitPortalToast({ kind: 'success', message: msg });
    await onRefresh();
  };

  const handleCreateRtv = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const supId = rtvSupplierId || suppliers[0]?.id || '';
    const skuId = rtvSkuId || uniqueSkus[0]?.skuId || '';
    if (!supId || !skuId) return;
    setBusyKey('create-rtv');
    const res = await adminFetch<ReturnToVendorDTO>('/api/v1/admin/procurement/rtvs', {
      method: 'POST',
      body: JSON.stringify({
        supplierId: supId,
        grnId: rtvGrnId || null,
        warehouseCode: rtvWarehouseCode,
        reason: rtvReason.trim(),
        items: [
          {
            skuId,
            qty: Math.max(1, Number(rtvQty) || 1),
            defectReasonCode: rtvDefectCode,
          },
        ],
      }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Không thể tạo phiếu xuất trả hàng lỗi RTV.' });
      return;
    }
    emitPortalToast({ kind: 'success', message: `Đã lập phiếu RTV ${res.data?.rtvNumber}.` });
    setShowRtvForm(false);
    await loadRtvData();
  };

  const handleApproveRtv = async (rtvId: string) => {
    setBusyKey(`approve-${rtvId}`);
    const res = await adminFetch(`/api/v1/admin/procurement/rtvs/${encodeURIComponent(rtvId)}/approve`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Duyệt RTV thất bại.' });
      return;
    }
    await loadRtvData();
  };

  const handleShipRtv = async (rtvId: string) => {
    setBusyKey(`ship-${rtvId}`);
    const res = await adminFetch(`/api/v1/admin/procurement/rtvs/${encodeURIComponent(rtvId)}/ship`, {
      method: 'POST',
      body: JSON.stringify({ carrierName: 'Chành xe / Xe xưởng thu hồi' }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Xuất trả RTV thất bại (kiểm tra rổ damaged_qty).' });
      return;
    }
    emitPortalToast({
      kind: 'success',
      message: 'Đã trừ damaged_qty (OUTBOUND_RTV) & tự động sinh Debit Note cấn trừ công nợ AP!',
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
      setFeedback({ kind: 'error', message: res.error?.message || 'Không thể in phiếu xuất trả RTV PDF.' });
      return;
    }
    triggerBlobDownload(res.data, `${rtv.rtvNumber}-phieu-tra-hang.pdf`);
  };

  const grnPag = usePagination(goodsReceipts, {
    defaultPageSize: 10,
  });
  const rtvPag = usePagination(rtvs, {
    defaultPageSize: 10,
  });
  const debitNotesPag = usePagination(debitNotes, {
    defaultPageSize: 10,
  });

  return (
    <div data-testid="inbound-grn-rtv-panel" className="space-y-6">
      {feedback ? (
        <p
          role="status"
          className={`rounded-2xl border px-4 py-2.5 text-xs ${
            feedback.kind === 'success'
              ? 'border-[#2E6B47]/35 bg-[#F2FBF6] text-[#1E4B32]'
              : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
          }`}
        >
          {feedback.message}
        </p>
      ) : null}

      {/* SECTION 1: GRN RECEIVING AGAINST CONFIRMED PO */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-5">
        <h3 className="font-editorial text-2xl text-[#1C1410]">
          1. Kiểm Nhận Nhập Kho Theo Đơn PO (GRN + QC Ảnh Lỗi + Landed Cost)
        </h3>
        {receivablePos.length === 0 ? (
          <p className="mt-3 text-xs text-[#7A6A5B]">
            Hiện chưa có PO nào ở trạng thái đã chốt (PO_CONFIRMED) chờ nhập kho. Hãy chốt đơn ở Tab 1 hoặc dùng Quick Direct GRN.
          </p>
        ) : (
          <form onSubmit={(e) => void handleCreateGrn(e)} className="mt-4 space-y-4">
            <div className="grid gap-3 md:grid-cols-3">
              <label className="text-xs text-[#5C4B41]">
                Chọn PO đã chốt (PO_CONFIRMED)
                <select
                  value={activePo?.id || ''}
                  onChange={(e) => setSelectedPoId(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 text-xs"
                >
                  {receivablePos.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.poNumber} · {p.supplierName} ({p.totalReceivedQty}/{p.totalOrderedQty})
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs text-[#5C4B41]">
                Ảnh biên nhận chành xe / phiếu gửi (URL)
                <input
                  type="text"
                  value={carrierReceiptPhotoUrl}
                  onChange={(e) => setCarrierReceiptPhotoUrl(e.target.value)}
                  placeholder="https://... (tùy chọn)"
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 text-xs"
                />
              </label>
              <label className="text-xs text-[#5C4B41]">
                Ghi chú kiểm nhận kho
                <input
                  type="text"
                  value={grnNote}
                  onChange={(e) => setGrnNote(e.target.value)}
                  placeholder="VD: Nhận đủ 3 kiện, có 2 áo lỗi chỉ"
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 text-xs"
                />
              </label>
            </div>

            {showCostData ? (
              <div className="grid gap-3 md:grid-cols-3">
                <label className="text-xs text-[#5C4B41]">
                  Cước vận chuyển (Freight VND)
                  <input
                    type="number"
                    min={0}
                    value={freightCostVnd}
                    onChange={(e) => setFreightCostVnd(Math.max(0, Number(e.target.value) || 0))}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 text-xs"
                  />
                </label>
                <label className="text-xs text-[#5C4B41]">
                  Thuế nhập khẩu (Import Duty VND)
                  <input
                    type="number"
                    min={0}
                    value={importDutyVnd}
                    onChange={(e) => setImportDutyVnd(Math.max(0, Number(e.target.value) || 0))}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 text-xs"
                  />
                </label>
                <label className="text-xs text-[#5C4B41]">
                  Phí đóng gói / Bốc xếp (Packaging VND)
                  <input
                    type="number"
                    min={0}
                    value={packagingCostVnd}
                    onChange={(e) => setPackagingCostVnd(Math.max(0, Number(e.target.value) || 0))}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 text-xs"
                  />
                </label>
              </div>
            ) : null}

            <div className="space-y-2">
              {grnLines.map((line) => (
                <div
                  key={line.poItemId}
                  className="grid items-center gap-2 rounded-xl border border-[#B08A4A]/25 bg-[#FBF7EF]/60 p-2.5 text-xs md:grid-cols-12"
                >
                  <div className="md:col-span-3">
                    <p className="font-mono font-semibold text-[#1C1410]">{line.skuCode}</p>
                    <p className="text-[10px] text-[#7A6A5B]">
                      Đặt: {line.orderedQty} · Đã đạt: {line.alreadyAccepted}
                    </p>
                  </div>
                  <input
                    type="number"
                    min={0}
                    value={line.acceptedQty}
                    onChange={(e) => {
                      const acc = Math.max(0, Number(e.target.value) || 0);
                      setGrnLines((prev) =>
                        prev.map((r) =>
                          r.poItemId === line.poItemId
                            ? { ...r, acceptedQty: acc, receivedQty: acc + r.rejectedDefectQty }
                            : r,
                        ),
                      );
                    }}
                    className="rounded-lg border border-[#2E6B47]/35 bg-white px-2 py-1.5 md:col-span-2"
                    placeholder="SL Đạt"
                  />
                  <input
                    type="number"
                    min={0}
                    value={line.rejectedDefectQty}
                    onChange={(e) => {
                      const rej = Math.max(0, Number(e.target.value) || 0);
                      setGrnLines((prev) =>
                        prev.map((r) =>
                          r.poItemId === line.poItemId
                            ? { ...r, rejectedDefectQty: rej, receivedQty: r.acceptedQty + rej }
                            : r,
                        ),
                      );
                    }}
                    className="rounded-lg border border-[#8B2E2E]/35 bg-white px-2 py-1.5 md:col-span-2"
                    placeholder="SL Lỗi"
                  />
                  <select
                    value={line.defectReasonCode}
                    onChange={(e) =>
                      setGrnLines((prev) =>
                        prev.map((r) =>
                          r.poItemId === line.poItemId ? { ...r, defectReasonCode: e.target.value } : r,
                        ),
                      )
                    }
                    className="rounded-lg border border-[#B08A4A]/30 bg-white px-2 py-1.5 md:col-span-3"
                  >
                    {DEFECT_REASONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={line.qcPhotoUrl}
                    onChange={(e) =>
                      setGrnLines((prev) =>
                        prev.map((r) =>
                          r.poItemId === line.poItemId ? { ...r, qcPhotoUrl: e.target.value } : r,
                        ),
                      )
                    }
                    placeholder="URL ảnh lỗi QC"
                    className="rounded-lg border border-[#B08A4A]/30 bg-white px-2 py-1.5 md:col-span-2"
                  />
                </div>
              ))}
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={busyKey === 'create-grn'}
                className="rounded-full bg-[#1C1410] px-5 py-2 text-xs font-semibold text-[#EBCF8F]"
              >
                {busyKey === 'create-grn' ? 'Đang nhập kho...' : 'Xác nhận Nhập Kho GRN'}
              </button>
            </div>
          </form>
        )}

        {/* Recent GRNs */}
        <div className="mt-5 border-t border-[#B08A4A]/20 pt-4">
          <h4 className="text-xs font-semibold text-[#7A6A5B]">
            Phiếu Nhập Kho (GRN) gần đây ({goodsReceipts.length})
          </h4>
          {grnPag.paginatedItems.length === 0 ? (
            <p className="mt-2 rounded-2xl border border-[#B08A4A]/20 bg-[#FBF7EF]/50 p-4 text-center text-xs text-[#7A6A5B]">
              Chưa có phiếu nhập kho GRN nào.
            </p>
          ) : (
            <div className="mt-2 grid gap-2 md:grid-cols-2">
              {grnPag.paginatedItems.map((grn) => (
                <div
                  key={grn.id}
                  className="flex items-center justify-between gap-2 rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/50 px-3.5 py-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <p className="truncate font-mono font-semibold tabular-nums text-[#1C1410]" title={`${grn.grnNumber} · ${grn.poNumber}`}>
                      {grn.grnNumber} · <span className="text-[#8A672C]">{grn.poNumber}</span>
                    </p>
                    <p className="text-[11px] tabular-nums text-[#5C4B41]">
                      Đạt: <strong className="text-[#1E4B32]">{grn.totalAcceptedQty}</strong> · Lỗi:{' '}
                      <strong className="text-[#8B2E2E]">{grn.totalRejectedQty}</strong> · Kho {grn.warehouseCode}
                    </p>
                  </div>
                  <span className="shrink-0 whitespace-nowrap font-mono text-[10px] tabular-nums text-[#7A6A5B]">
                    {formatDateTime(grn.createdAt)}
                  </span>
                </div>
              ))}
            </div>
          )}
          <PaginationBar
            page={grnPag.page}
            pageSize={grnPag.pageSize}
            totalItems={grnPag.totalItems}
            onPageChange={grnPag.setPage}
            onPageSizeChange={grnPag.setPageSize}
            pageSizeOptions={grnPag.pageSizeOptions}
            itemLabel="phiếu GRN"
            compact
            className="mt-3 rounded-2xl border border-[#B08A4A]/20"
          />
        </div>
      </section>

      {/* SECTION 2: RTV & AUTO DEBIT NOTES */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-editorial text-2xl text-[#1C1410]">
              2. Xuất Trả Hàng Lỗi Về Xưởng (RTV) &amp; Tự Cấn Trừ Debit Note
            </h3>
            <p className="text-xs text-[#7A6A5B]">
              Xuất trả từ rổ hàng lỗi (damaged_qty → OUTBOUND_RTV), in phiếu RTV kẹp bao hàng gửi xưởng và tự trừ công nợ AP.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowRtvForm((v) => !v)}
            className="rounded-full border border-[#8B2E2E]/45 bg-[#FFF5F4] px-4 py-2 text-xs font-semibold text-[#8B2E2E]"
          >
            {showRtvForm ? 'Đóng form RTV' : '+ Lập Phiếu Trả Hàng Lỗi (RTV)'}
          </button>
        </div>

        {showRtvForm ? (
          <form
            onSubmit={(e) => void handleCreateRtv(e)}
            className="mt-4 grid gap-3 rounded-2xl border border-[#8B2E2E]/30 bg-[#FFF5F4]/60 p-4 text-xs md:grid-cols-3"
          >
            <select
              value={rtvSupplierId || suppliers[0]?.id || ''}
              onChange={(e) => setRtvSupplierId(e.target.value)}
              className="rounded-xl border border-[#8B2E2E]/30 bg-white px-3 py-2"
            >
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.code} · {s.name}
                </option>
              ))}
            </select>
            <select
              value={rtvGrnId}
              onChange={(e) => setRtvGrnId(e.target.value)}
              className="rounded-xl border border-[#8B2E2E]/30 bg-white px-3 py-2"
            >
              <option value="">— Chọn GRN liên quan (tùy chọn) —</option>
              {goodsReceipts.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.grnNumber} ({g.poNumber})
                </option>
              ))}
            </select>
            <select
              value={rtvWarehouseCode}
              onChange={(e) => setRtvWarehouseCode(e.target.value)}
              className="rounded-xl border border-[#8B2E2E]/30 bg-white px-3 py-2"
            >
              {warehouses.map((w) => (
                <option key={w.id} value={w.code}>
                  {w.code} — {w.name}
                </option>
              ))}
            </select>
            <select
              value={rtvSkuId || uniqueSkus[0]?.skuId || ''}
              onChange={(e) => setRtvSkuId(e.target.value)}
              className="rounded-xl border border-[#8B2E2E]/30 bg-white px-3 py-2"
            >
              {uniqueSkus.map((s) => (
                <option key={s.skuId} value={s.skuId}>
                  {s.skuCode}
                </option>
              ))}
            </select>
            <input
              type="number"
              min={1}
              value={rtvQty}
              onChange={(e) => setRtvQty(Math.max(1, Number(e.target.value) || 1))}
              placeholder="SL trả lỗi"
              className="rounded-xl border border-[#8B2E2E]/30 bg-white px-3 py-2"
            />
            <select
              value={rtvDefectCode}
              onChange={(e) => setRtvDefectCode(e.target.value)}
              className="rounded-xl border border-[#8B2E2E]/30 bg-white px-3 py-2"
            >
              {DEFECT_REASONS.filter((d) => d.value).map((d) => (
                <option key={d.value} value={d.value}>
                  {d.label}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={rtvReason}
              onChange={(e) => setRtvReason(e.target.value)}
              className="rounded-xl border border-[#8B2E2E]/30 bg-white px-3 py-2 md:col-span-2"
            />
            <button
              type="submit"
              disabled={busyKey === 'create-rtv'}
              className="rounded-full bg-[#8B2E2E] px-4 py-2 font-semibold text-white"
            >
              Tạo Phiếu RTV
            </button>
          </form>
        ) : null}

        <div className="mt-4 space-y-2.5">
          {rtvPag.paginatedItems.length === 0 ? (
            <p className="rounded-2xl border border-[#B08A4A]/20 bg-[#FBF7EF]/50 p-5 text-center text-xs text-[#7A6A5B]">
              Chưa có phiếu xuất trả hàng lỗi RTV nào.
            </p>
          ) : (
            rtvPag.paginatedItems.map((rtv) => (
              <div
                key={rtv.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/50 p-3.5 text-xs"
              >
                <div className="min-w-0">
                  <p
                    title={`${rtv.rtvNumber} · ${rtv.supplierName ?? ''}`}
                    className="max-w-[360px] truncate font-mono font-semibold text-[#1C1410]"
                  >
                    {rtv.rtvNumber} · <span className="text-[#5C4B41]">{rtv.supplierName}</span>
                  </p>
                  <p className="mt-0.5 text-[11px] tabular-nums text-[#5C4B41]">
                    SL trả: <strong>{rtv.totalReturnQty}</strong>
                    {showCostData && rtv.totalReturnValueVnd !== undefined
                      ? ` · Giá trị cấn trừ: ${FORMAT_VND(rtv.totalReturnValueVnd)}`
                      : ''}
                    {rtv.debitNote ? ` · Debit Note: ${rtv.debitNote.debitNoteNumber}` : ''}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <span className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] ${RTV_STATUS_STYLE[rtv.status]}`}>
                    {rtv.status}
                  </span>
                  <button
                    type="button"
                    disabled={busyKey === `slip-${rtv.id}`}
                    onClick={() => void handleDownloadRtvSlip(rtv)}
                    className="shrink-0 whitespace-nowrap rounded-lg border border-[#B08A4A]/45 bg-white px-2.5 py-1 text-[11px] font-medium text-[#1C1410]"
                  >
                    🖨️ In Phiếu RTV PDF
                  </button>
                  {rtv.status === RtvStatus.DRAFT ? (
                    <button
                      type="button"
                      disabled={busyKey === `approve-${rtv.id}`}
                      onClick={() => void handleApproveRtv(rtv.id)}
                      className="shrink-0 whitespace-nowrap rounded-lg bg-[#2E5A8B] px-2.5 py-1 text-[11px] font-semibold text-white"
                    >
                      Duyệt RTV
                    </button>
                  ) : null}
                  {rtv.status === RtvStatus.APPROVED ? (
                    <button
                      type="button"
                      disabled={busyKey === `ship-${rtv.id}`}
                      onClick={() => void handleShipRtv(rtv.id)}
                      className="shrink-0 whitespace-nowrap rounded-lg bg-[#8B2E2E] px-2.5 py-1 text-[11px] font-semibold text-white"
                    >
                      Xuất trả &amp; Cấn trừ AP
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
            itemLabel="phiếu RTV"
            compact
            className="rounded-2xl border border-[#B08A4A]/20"
          />
          {debitNotes.length > 0 && showCostData ? (
            <div className="pt-2">
              <p className="text-[11px] font-semibold text-[#7A6A5B]">
                Phiếu cấn trừ Debit Notes đã phát hành ({debitNotes.length})
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {debitNotesPag.paginatedItems.map((dn) => (
                  <span
                    key={dn.id}
                    className="whitespace-nowrap rounded-full border border-[#8B2E2E]/30 bg-[#FFF5F4] px-2.5 py-1 font-mono text-[11px] tabular-nums text-[#8B2E2E]"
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
                itemLabel="Debit Note"
                compact
                className="mt-2 rounded-2xl border border-[#B08A4A]/20"
              />
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
