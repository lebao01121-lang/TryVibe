'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  PurchaseOrderStatus,
  type GoodsReceiptDTO,
  type SupplierShipmentAsnDTO,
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
  ASN_STATUS_STYLE,
  FORMAT_VND,
  formatDateTime,
  type ExtendedPurchaseOrder,
} from './procurement-utils';

export interface AsnGrnPanelProps {
  purchaseOrders: readonly ExtendedPurchaseOrder[];
  goodsReceipts: readonly GoodsReceiptDTO[];
  preselectedPoId?: string;
  showCostData: boolean;
  onRefresh: () => Promise<void>;
}

interface GrnDraftLine {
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

const DEFECT_REASON_OPTIONS = [
  { value: '', label: 'Không lỗi' },
  { value: 'STITCH_DEFECT', label: 'STITCH_DEFECT · Lỗi đường may' },
  { value: 'FABRIC_STAIN', label: 'FABRIC_STAIN · Vết bẩn / ố vải' },
  { value: 'WRONG_SIZE_SPEC', label: 'WRONG_SIZE_SPEC · Sai thông số rập' },
  { value: 'COLOR_MISMATCH', label: 'COLOR_MISMATCH · Sai màu nhuộm' },
  { value: 'DAMAGED_TRANSIT', label: 'DAMAGED_TRANSIT · Hư hỏng vận chuyển' },
] as const;

export function AsnGrnPanel({
  purchaseOrders,
  goodsReceipts,
  preselectedPoId,
  showCostData,
  onRefresh,
}: AsnGrnPanelProps) {
  const [asns, setAsns] = useState<SupplierShipmentAsnDTO[]>([]);
  const [loadingAsns, setLoadingAsns] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // GRN Form
  const [selectedGrnPoId, setSelectedGrnPoId] = useState(preselectedPoId || '');
  const [selectedAsnId, setSelectedAsnId] = useState('');
  const [grnNote, setGrnNote] = useState('');
  const [freightCostVnd, setFreightCostVnd] = useState(0);
  const [importDutyVnd, setImportDutyVnd] = useState(0);
  const [packagingCostVnd, setPackagingCostVnd] = useState(0);
  const [otherLandedCostVnd, setOtherLandedCostVnd] = useState(0);
  const [grnLines, setGrnLines] = useState<GrnDraftLine[]>([]);

  const loadAsns = useCallback(async () => {
    setLoadingAsns(true);
    const res = await adminFetch<unknown>('/api/v1/admin/procurement/asns');
    if (res.ok) {
      setAsns(
        extractList<SupplierShipmentAsnDTO>(res.data, ['items', 'asns', 'list']),
      );
    }
    setLoadingAsns(false);
  }, []);

  useEffect(() => {
    void loadAsns();
  }, [loadAsns]);

  const receivablePos = useMemo(
    () =>
      purchaseOrders.filter(
        (po) =>
          po.status === PurchaseOrderStatus.PO_CONFIRMED ||
          po.status === PurchaseOrderStatus.NCC_DA_XAC_NHAN ||
          po.status === PurchaseOrderStatus.PARTIALLY_SHIPPED ||
          po.status === PurchaseOrderStatus.IN_TRANSIT ||
          po.status === PurchaseOrderStatus.HOAN_TAT_MOT_PHAN,
      ),
    [purchaseOrders],
  );

  const populateGrnForPo = useCallback(
    (poId: string, asn?: SupplierShipmentAsnDTO) => {
      setSelectedGrnPoId(poId);
      setSelectedAsnId(asn?.id || '');
      const targetPo = purchaseOrders.find((p) => p.id === poId);
      if (!targetPo) {
        setGrnLines([]);
        return;
      }
      const batchDefault = `BATCH-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
      setGrnLines(
        targetPo.items.map((item) => {
          const asnItem = asn?.items.find(
            (ai) => ai.poItemId === item.id || ai.skuId === item.skuId,
          );
          const remaining = Math.max(0, item.orderedQty - item.acceptedQty);
          const received = asnItem?.shippedQty ?? (remaining || 1);
          return {
            poItemId: item.id,
            skuId: item.skuId,
            skuCode: item.skuCode,
            orderedQty: item.orderedQty,
            alreadyAccepted: item.acceptedQty,
            receivedQty: received,
            acceptedQty: received,
            rejectedDefectQty: 0,
            batchCode: asnItem?.batchCode || batchDefault,
            defectReasonCode: '',
            qcPhotoUrl: '',
          };
        }),
      );
    },
    [purchaseOrders],
  );

  useEffect(() => {
    if (preselectedPoId && preselectedPoId !== selectedGrnPoId) {
      populateGrnForPo(preselectedPoId);
    }
  }, [preselectedPoId, selectedGrnPoId, populateGrnForPo]);

  const handleDownloadPackingListPdf = async (asn: SupplierShipmentAsnDTO) => {
    setBusyKey(`pdf-${asn.id}`);
    const res = await adminFetchBlob(
      `/api/v1/admin/procurement/asns/${encodeURIComponent(asn.id)}/packing-list-pdf`,
    );
    if (res.ok && res.data) {
      triggerBlobDownload(res.data, `PackingList-${asn.asnNumber}.pdf`);
      emitPortalToast({
        kind: 'success',
        title: 'TẢI PACKING LIST PDF',
        message: `Đã tải phiếu đóng gói kiện hàng ${asn.asnNumber}.pdf.`,
      });
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể tải Packing List PDF cho ${asn.asnNumber}.`,
      });
    }
    setBusyKey(null);
  };

  const updateGrnLine = (idx: number, patch: Partial<GrnDraftLine>) => {
    setGrnLines((prev) =>
      prev.map((line, i) => {
        if (i !== idx) return line;
        const next = { ...line, ...patch };
        if (patch.receivedQty !== undefined) {
          const r = Math.max(1, patch.receivedQty);
          const rej = Math.min(r, next.rejectedDefectQty);
          next.receivedQty = r;
          next.rejectedDefectQty = rej;
          next.acceptedQty = r - rej;
        } else if (patch.acceptedQty !== undefined) {
          const acc = Math.min(next.receivedQty, Math.max(0, patch.acceptedQty));
          next.acceptedQty = acc;
          next.rejectedDefectQty = Math.max(0, next.receivedQty - acc);
        } else if (patch.rejectedDefectQty !== undefined) {
          const rej = Math.min(
            next.receivedQty,
            Math.max(0, patch.rejectedDefectQty),
          );
          next.rejectedDefectQty = rej;
          next.acceptedQty = Math.max(0, next.receivedQty - rej);
        }
        return next;
      }),
    );
  };

  const handleSubmitGrn = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const targetPo = purchaseOrders.find((p) => p.id === selectedGrnPoId);
    if (!targetPo || grnLines.length === 0) return;

    setBusyKey('create-grn');
    setFeedback(null);

    const res = await adminFetch<GoodsReceiptDTO>(
      '/api/v1/admin/procurement/goods-receipts',
      {
        method: 'POST',
        body: JSON.stringify({
          poId: targetPo.id,
          asnId: selectedAsnId || undefined,
          warehouseCode: targetPo.warehouseCode,
          note: grnNote.trim() || undefined,
          freightCostVnd: Math.max(0, Number(freightCostVnd) || 0),
          importDutyVnd: Math.max(0, Number(importDutyVnd) || 0),
          packagingCostVnd: Math.max(0, Number(packagingCostVnd) || 0),
          otherLandedCostVnd: Math.max(0, Number(otherLandedCostVnd) || 0),
          items: grnLines.map((l) => ({
            poItemId: l.poItemId,
            skuId: l.skuId,
            receivedQty: l.receivedQty,
            acceptedQty: l.acceptedQty,
            rejectedDefectQty: l.rejectedDefectQty,
            batchCode: l.batchCode.trim() || 'BATCH-01',
            defectReasonCode: l.defectReasonCode || undefined,
            qcPhotos: l.qcPhotoUrl.trim() ? [l.qcPhotoUrl.trim()] : undefined,
          })),
        }),
      },
    );

    if (res.ok) {
      const totalAcc = grnLines.reduce((s, l) => s + l.acceptedQty, 0);
      const totalRej = grnLines.reduce((s, l) => s + l.rejectedDefectQty, 0);
      const msg = `Đã lập biên bản GRN ${res.data?.grnNumber ?? ''}: +${totalAcc} đạt chuẩn nhập kho, +${totalRej} lỗi trả xưởng (Landed Cost & WAC đã đồng bộ).`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'NGHIỆM THU GRN', message: msg });
      setSelectedGrnPoId('');
      setSelectedAsnId('');
      setGrnLines([]);
      setGrnNote('');
      setFreightCostVnd(0);
      setImportDutyVnd(0);
      setPackagingCostVnd(0);
      setOtherLandedCostVnd(0);
      await Promise.all([loadAsns(), onRefresh()]);
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          'Lập phiếu nghiệm thu GRN thất bại. Kiểm tra trạng thái PO và số lượng.',
      });
    }
    setBusyKey(null);
  };

  const asnsPag = usePagination(asns, {
    defaultPageSize: 10,
  });
  const grnsPag = usePagination(goodsReceipts, {
    defaultPageSize: 10,
  });

  return (
    <div data-testid="procurement-subtab-asn-grn" className="space-y-6">
      {/* Incoming ASN Schedule */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6 text-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              Advance Shipping Notices (ASN) · Lịch giao kiện &amp; Packing List
              PDF
            </p>
            <h3 className="font-editorial mt-0.5 text-3xl text-[#1C1410]">
              Phiếu Báo Giao Hàng ASN ({asns.length})
            </h3>
          </div>
          <button
            type="button"
            disabled={loadingAsns}
            onClick={() => void loadAsns()}
            className="rounded-full border border-[#B08A4A]/45 px-4 py-1.5 text-[#8A672C]"
          >
            {loadingAsns ? 'Đang tải...' : 'Làm mới ASN'}
          </button>
        </div>

        <div className="mt-4 space-y-2.5">
          {asns.length === 0 ? (
            <p className="rounded-2xl border border-[#B08A4A]/20 bg-[#FBF7EF] p-6 text-center text-[#7A6A5B]">
              Chưa có phiếu báo giao ASN nào từ nhà cung cấp.
            </p>
          ) : (
            asnsPag.paginatedItems.map((asn) => (
              <article
                key={asn.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/75 p-4"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="whitespace-nowrap font-mono text-sm tabular-nums text-[#1C1410]">
                      {asn.asnNumber}
                    </strong>
                    <span
                      className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${ASN_STATUS_STYLE[asn.status]}`}
                    >
                      {asn.status}
                    </span>
                    <span className="whitespace-nowrap rounded-full bg-white px-2.5 py-0.5 font-mono text-[10px] text-[#5C4B41]">
                      PO: {asn.poNumber || asn.poId.slice(0, 10)}
                    </span>
                    <span className="whitespace-nowrap rounded-full bg-white px-2.5 py-0.5 font-mono text-[10px] tabular-nums text-[#8A672C]">
                      {asn.cartonCount} thùng
                    </span>
                  </div>
                  <p className="font-mono text-[11px] tabular-nums text-[#5C4B41]">
                    VC: {asn.carrierName} ({asn.vehicleOrTracking})
                    {asn.driverPhone ? ` · Tài xế: ${asn.driverPhone}` : ''} ·
                    ETA: {asn.etaDate} · Kho: {asn.warehouseCode || '—'}
                  </p>
                  {asn.items.length > 0 ? (
                    <p
                      title={asn.items
                        .map(
                          (it) =>
                            `${it.skuCode || it.skuId.slice(0, 8)} × ${it.shippedQty} [${it.batchCode}]`,
                        )
                        .join(' · ')}
                      className="max-w-[600px] truncate font-mono text-[10.5px] tabular-nums text-[#7A6A5B]"
                    >
                      Lô hàng:{' '}
                      {asn.items
                        .map(
                          (it) =>
                            `${it.skuCode || it.skuId.slice(0, 8)} × ${it.shippedQty} [${it.batchCode}]`,
                        )
                        .join(' · ')}
                    </p>
                  ) : null}
                </div>

                <div className="flex shrink-0 flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busyKey === `pdf-${asn.id}`}
                    onClick={() => void handleDownloadPackingListPdf(asn)}
                    className="shrink-0 whitespace-nowrap rounded-full border border-[#1C1410] bg-white px-3.5 py-1.5 text-[10.5px] font-medium text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                  >
                    {busyKey === `pdf-${asn.id}`
                      ? 'Đang tải...'
                      : '↓ Packing List PDF'}
                  </button>
                  {asn.status !== 'RECEIVED' && asn.status !== 'CANCELLED' ? (
                    <button
                      type="button"
                      onClick={() => populateGrnForPo(asn.poId, asn)}
                      className="shrink-0 whitespace-nowrap rounded-full bg-[#1E4B32] px-4 py-1.5 text-[10.5px] font-medium text-white hover:opacity-90"
                    >
                      Nghiệm thu GRN theo ASN này
                    </button>
                  ) : null}
                </div>
              </article>
            ))
          )}
        </div>
        <PaginationBar
          page={asnsPag.page}
          pageSize={asnsPag.pageSize}
          totalItems={asnsPag.totalItems}
          onPageChange={asnsPag.setPage}
          onPageSizeChange={asnsPag.setPageSize}
          pageSizeOptions={asnsPag.pageSizeOptions}
          itemLabel="phiếu ASN"
          compact
          className="mt-4 rounded-2xl border border-[#B08A4A]/20"
        />
      </section>

      {/* GRN Creation Form (linked to PO + optional ASN + Landed Cost + Defect photos/reasons) */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6 text-xs">
        <p className="ledger-eyebrow text-[#8A672C]">
          Goods Receipt Note (GRN) · Linked ASN · Landed Cost &amp; Defect QC
        </p>
        <h3 className="font-editorial mt-1 text-3xl text-[#1C1410]">
          Lập Biên bản Nghiệm thu Nhập kho &amp; Phân bổ Landed Cost
        </h3>

        {feedback ? (
          <div
            role="status"
            className={`mt-4 rounded-2xl border px-4 py-3 ${
              feedback.kind === 'success'
                ? 'border-[#2E6B47]/35 bg-[#F2FBF6] text-[#1E4B32]'
                : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
            }`}
          >
            {feedback.message}
          </div>
        ) : null}

        <form onSubmit={handleSubmitGrn} className="mt-4 space-y-4">
          <div className="grid gap-3 md:grid-cols-3">
            <label className="block">
              <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                Chọn PO cần nhập kho ({receivablePos.length})
              </span>
              <select
                value={selectedGrnPoId}
                onChange={(e) => populateGrnForPo(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2"
              >
                <option value="">-- Chọn PO --</option>
                {receivablePos.map((po) => (
                  <option key={po.id} value={po.id}>
                    {po.poNumber} · {po.warehouseCode} · {po.status}
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                Liên kết ASN (tùy chọn)
              </span>
              <select
                value={selectedAsnId}
                onChange={(e) => {
                  const asn = asns.find((a) => a.id === e.target.value);
                  if (asn) {
                    populateGrnForPo(asn.poId, asn);
                  } else {
                    setSelectedAsnId('');
                  }
                }}
                className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 font-mono"
              >
                <option value="">Không gắn ASN</option>
                {asns
                  .filter(
                    (a) =>
                      !selectedGrnPoId || a.poId === selectedGrnPoId,
                  )
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.asnNumber} ({a.status})
                    </option>
                  ))}
              </select>
            </label>

            <label className="block">
              <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                Ghi chú kiểm nhập
              </span>
              <input
                type="text"
                value={grnNote}
                onChange={(e) => setGrnNote(e.target.value)}
                placeholder="VD: Kiểm lô vải lụa, tách 2 chiếc lỗi đường may..."
                className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2"
              />
            </label>
          </div>

          {/* Landed Cost Inputs (Cost-Gated) */}
          {showCostData ? (
            <div className="grid gap-3 rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/80 p-3.5 sm:grid-cols-4">
              <label className="block">
                <span className="text-[10px] uppercase text-[#8A672C]">
                  Phí vận tải (Freight ₫)
                </span>
                <input
                  type="number"
                  min={0}
                  step={10000}
                  value={freightCostVnd}
                  onChange={(e) => setFreightCostVnd(Number(e.target.value))}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-1.5 font-mono"
                />
              </label>
              <label className="block">
                <span className="text-[10px] uppercase text-[#8A672C]">
                  Thuế nhập khẩu (Duty ₫)
                </span>
                <input
                  type="number"
                  min={0}
                  step={10000}
                  value={importDutyVnd}
                  onChange={(e) => setImportDutyVnd(Number(e.target.value))}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-1.5 font-mono"
                />
              </label>
              <label className="block">
                <span className="text-[10px] uppercase text-[#8A672C]">
                  Đóng gói / Bao bì (₫)
                </span>
                <input
                  type="number"
                  min={0}
                  step={10000}
                  value={packagingCostVnd}
                  onChange={(e) => setPackagingCostVnd(Number(e.target.value))}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-1.5 font-mono"
                />
              </label>
              <label className="block">
                <span className="text-[10px] uppercase text-[#8A672C]">
                  Chi phí khác (Other ₫)
                </span>
                <input
                  type="number"
                  min={0}
                  step={10000}
                  value={otherLandedCostVnd}
                  onChange={(e) =>
                    setOtherLandedCostVnd(Number(e.target.value))
                  }
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-1.5 font-mono"
                />
              </label>
            </div>
          ) : null}

          {grnLines.length > 0 ? (
            <div className="space-y-2.5">
              {grnLines.map((line, idx) => (
                <div
                  key={line.poItemId}
                  className="space-y-2.5 rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF] p-4"
                >
                  <div className="grid gap-3 md:grid-cols-5">
                    <div>
                      <p className="font-mono font-semibold text-[#1C1410]">
                        {line.skuCode}
                      </p>
                      <p className="text-[11px] text-[#7A6A5B]">
                        Đặt {line.orderedQty} · Đã nhập {line.alreadyAccepted}
                      </p>
                    </div>

                    <label className="block">
                      <span className="text-[10px] uppercase text-[#5C4B41]">
                        Thực nhận
                      </span>
                      <input
                        type="number"
                        min={1}
                        value={line.receivedQty}
                        onChange={(e) =>
                          updateGrnLine(idx, {
                            receivedQty: Number(e.target.value),
                          })
                        }
                        className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-1.5 font-mono"
                      />
                    </label>

                    <label className="block">
                      <span className="text-[10px] uppercase text-[#1E4B32]">
                        Đạt chuẩn
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={line.receivedQty}
                        value={line.acceptedQty}
                        onChange={(e) =>
                          updateGrnLine(idx, {
                            acceptedQty: Number(e.target.value),
                          })
                        }
                        className="mt-1 w-full rounded-xl border border-[#2E6B47]/40 bg-[#F2FBF6] px-2.5 py-1.5 font-mono font-semibold text-[#1E4B32]"
                      />
                    </label>

                    <label className="block">
                      <span className="text-[10px] uppercase text-[#8B2E2E]">
                        Lỗi trả xưởng
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={line.receivedQty}
                        value={line.rejectedDefectQty}
                        onChange={(e) =>
                          updateGrnLine(idx, {
                            rejectedDefectQty: Number(e.target.value),
                          })
                        }
                        className="mt-1 w-full rounded-xl border border-[#8B2E2E]/35 bg-[#FFF5F4] px-2.5 py-1.5 font-mono font-semibold text-[#8B2E2E]"
                      />
                    </label>

                    <label className="block">
                      <span className="text-[10px] uppercase text-[#8A672C]">
                        Mã lô (batchCode)
                      </span>
                      <input
                        type="text"
                        required
                        value={line.batchCode}
                        onChange={(e) =>
                          updateGrnLine(idx, { batchCode: e.target.value })
                        }
                        className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-1.5 font-mono"
                      />
                    </label>
                  </div>

                  {line.rejectedDefectQty > 0 ? (
                    <div className="grid gap-2.5 border-t border-[#8B2E2E]/20 pt-2.5 sm:grid-cols-2">
                      <label className="block">
                        <span className="text-[10px] uppercase text-[#8B2E2E]">
                          Mã lý do lỗi QC (defectReasonCode)
                        </span>
                        <select
                          value={line.defectReasonCode}
                          onChange={(e) =>
                            updateGrnLine(idx, {
                              defectReasonCode: e.target.value,
                            })
                          }
                          className="mt-1 w-full rounded-xl border border-[#8B2E2E]/35 bg-white px-2.5 py-1.5"
                        >
                          {DEFECT_REASON_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block">
                        <span className="text-[10px] uppercase text-[#8B2E2E]">
                          URL ảnh chụp hàng lỗi (qcPhotos)
                        </span>
                        <input
                          type="url"
                          value={line.qcPhotoUrl}
                          onChange={(e) =>
                            updateGrnLine(idx, { qcPhotoUrl: e.target.value })
                          }
                          placeholder="https://... hoặc http://127.0.0.1:9000/..."
                          className="mt-1 w-full rounded-xl border border-[#8B2E2E]/35 bg-white px-2.5 py-1.5 font-mono"
                        />
                      </label>
                    </div>
                  ) : null}
                </div>
              ))}

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={busyKey === 'create-grn'}
                  className="rounded-full bg-[#1C1410] px-6 py-2.5 font-medium uppercase tracking-[0.16em] text-[#EBCF8F]"
                >
                  {busyKey === 'create-grn'
                    ? 'Đang ghi sổ kho & WAC...'
                    : 'Xác nhận nhập kho GRN'}
                </button>
              </div>
            </div>
          ) : null}
        </form>

        {/* Recent GRNs */}
        {goodsReceipts.length > 0 ? (
          <div className="mt-6 border-t border-[#B08A4A]/20 pt-5">
            <p className="ledger-eyebrow text-[#8A672C]">
              Biên bản GRN gần đây ({goodsReceipts.length})
            </p>
            <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
              {grnsPag.paginatedItems.map((grn) => (
                <div
                  key={grn.id}
                  className="rounded-2xl border border-[#B08A4A]/20 bg-[#FBF7EF]/70 p-3.5"
                >
                  <div className="flex items-center justify-between gap-2 font-mono tabular-nums">
                    <strong className="truncate text-[#1C1410]">{grn.grnNumber}</strong>
                    <span className="shrink-0 whitespace-nowrap text-[10px] text-[#7A6A5B]">
                      {formatDateTime(grn.createdAt)}
                    </span>
                  </div>
                  <p className="mt-1 font-mono text-[11px] tabular-nums">
                    <span className="text-[#1E4B32]">
                      Đạt: +{grn.totalAcceptedQty}
                    </span>{' '}
                    ·{' '}
                    <span className="text-[#8B2E2E]">
                      Lỗi: {grn.totalRejectedQty}
                    </span>
                    {showCostData && grn.payableAmountVnd != null
                      ? ` · Công nợ: ${FORMAT_VND(grn.payableAmountVnd)}`
                      : ''}
                  </p>
                </div>
              ))}
            </div>
            <PaginationBar
              page={grnsPag.page}
              pageSize={grnsPag.pageSize}
              totalItems={grnsPag.totalItems}
              onPageChange={grnsPag.setPage}
              onPageSizeChange={grnsPag.setPageSize}
              pageSizeOptions={grnsPag.pageSizeOptions}
              itemLabel="biên bản GRN"
              compact
              className="mt-3 rounded-2xl border border-[#B08A4A]/20"
            />
          </div>
        ) : null}
      </section>
    </div>
  );
}
