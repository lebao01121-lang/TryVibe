'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  RtvStatus,
  type GoodsReceiptDTO,
  type ReturnToVendorDTO,
  type StockLevelAdminDto,
  type SupplierDebitNoteDTO,
  type SupplierInvoiceDTO,
  type ThreeWayMatchResult,
  type WarehouseDto,
} from '@atelier/contracts';
import { adminFetch, extractList } from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  FORMAT_VND,
  MATCH_STATUS_STYLE,
  RTV_STATUS_STYLE,
  formatDateTime,
  type ExtendedSupplier,
} from './procurement-utils';

export interface ThreeWayMatchRtvPanelProps {
  suppliers: readonly ExtendedSupplier[];
  goodsReceipts: readonly GoodsReceiptDTO[];
  warehouses: readonly WarehouseDto[];
  uniqueSkus: readonly StockLevelAdminDto[];
  showCostData: boolean;
  onRefresh: () => Promise<void>;
}

export function ThreeWayMatchRtvPanel({
  suppliers,
  goodsReceipts,
  warehouses,
  uniqueSkus,
  showCostData,
  onRefresh,
}: ThreeWayMatchRtvPanelProps) {
  const [invoices, setInvoices] = useState<SupplierInvoiceDTO[]>([]);
  const [rtvs, setRtvs] = useState<ReturnToVendorDTO[]>([]);
  const [debitNotes, setDebitNotes] = useState<SupplierDebitNoteDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Create RTV form
  const [showRtvForm, setShowRtvForm] = useState(false);
  const [rtvSupplierId, setRtvSupplierId] = useState(suppliers[0]?.id ?? '');
  const [rtvGrnId, setRtvGrnId] = useState('');
  const [rtvWarehouseCode, setRtvWarehouseCode] = useState(
    warehouses[0]?.code || 'CENTRAL_WH',
  );
  const [rtvSkuId, setRtvSkuId] = useState(uniqueSkus[0]?.skuId ?? '');
  const [rtvQty, setRtvQty] = useState(1);
  const [rtvDefectCode, setRtvDefectCode] = useState('STITCH_DEFECT');
  const [rtvReason, setRtvReason] = useState(
    'Xuất trả hàng lỗi nghiệm thu GRN về xưởng đối tác và cấn trừ công nợ',
  );

  const loadAll = useCallback(async () => {
    setLoading(true);
    const [invRes, rtvRes, dnRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/procurement/invoices'),
      adminFetch<unknown>('/api/v1/admin/procurement/rtvs'),
      adminFetch<unknown>('/api/v1/admin/procurement/debit-notes'),
    ]);
    if (invRes.ok) {
      setInvoices(
        extractList<SupplierInvoiceDTO>(invRes.data, ['items', 'invoices']),
      );
    }
    if (rtvRes.ok) {
      setRtvs(extractList<ReturnToVendorDTO>(rtvRes.data, ['items', 'rtvs']));
    }
    if (dnRes.ok) {
      setDebitNotes(
        extractList<SupplierDebitNoteDTO>(dnRes.data, ['items', 'debitNotes']),
      );
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleRun3WayMatch = async (invoice: SupplierInvoiceDTO) => {
    setBusyKey(`match-${invoice.id}`);
    setFeedback(null);
    const res = await adminFetch<ThreeWayMatchResult>(
      `/api/v1/admin/procurement/invoices/${encodeURIComponent(invoice.id)}/match`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (res.ok && res.data) {
      const r = res.data;
      const msg = r.matched
        ? `Đối chiếu 3 chiều KHỚP cho HĐ ${invoice.invoiceNumber} → AP_APPROVED!`
        : `HĐ ${invoice.invoiceNumber} bị treo VARIANCE_HOLD (chênh lệch ${FORMAT_VND(r.varianceVnd)}, SL lệch ${r.qtyVariance}).`;
      setFeedback({ kind: r.matched ? 'success' : 'error', message: msg });
      emitPortalToast({
        kind: r.matched ? 'success' : 'info',
        title: 'ĐỐI CHIẾU 3 CHIỀU (PO–GRN–HĐ)',
        message: msg,
      });
      await Promise.all([loadAll(), onRefresh()]);
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Đối chiếu 3 chiều cho HĐ ${invoice.invoiceNumber} thất bại.`,
      });
    }
    setBusyKey(null);
  };

  const handleCreateRtv = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const supId = rtvSupplierId || suppliers[0]?.id || '';
    const skuId = rtvSkuId || uniqueSkus[0]?.skuId || '';
    if (!supId || !skuId) return;

    setBusyKey('create-rtv');
    setFeedback(null);
    const matchedSku = uniqueSkus.find((s) => s.skuId === skuId);
    const matchedGrn = goodsReceipts.find((g) => g.id === rtvGrnId);

    const res = await adminFetch<ReturnToVendorDTO>(
      '/api/v1/admin/procurement/rtvs',
      {
        method: 'POST',
        body: JSON.stringify({
          supplierId: supId,
          grnId: rtvGrnId || undefined,
          poId: matchedGrn?.poId || undefined,
          warehouseCode: rtvWarehouseCode,
          reason: rtvReason.trim(),
          items: [
            {
              skuId,
              skuCode: matchedSku?.skuCode || undefined,
              qty: Math.max(1, Number(rtvQty) || 1),
              defectReasonCode: rtvDefectCode,
            },
          ],
        }),
      },
    );

    if (res.ok && res.data) {
      emitPortalToast({
        kind: 'success',
        title: 'TẠO PHIẾU XUẤT TRẢ RTV',
        message: `Đã tạo phiếu ${res.data.rtvNumber} cho hàng lỗi damaged_qty.`,
      });
      setShowRtvForm(false);
      await loadAll();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          'Tạo phiếu RTV thất bại. Kiểm tra số lượng damaged_qty tại kho.',
      });
    }
    setBusyKey(null);
  };

  const handleRtvStep = async (
    rtv: ReturnToVendorDTO,
    step: 'approve' | 'ship',
  ) => {
    setBusyKey(`rtv-${step}-${rtv.id}`);
    setFeedback(null);
    const res = await adminFetch<ReturnToVendorDTO>(
      `/api/v1/admin/procurement/rtvs/${encodeURIComponent(rtv.id)}/${step}`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (res.ok) {
      const msg =
        step === 'approve'
          ? `Đã duyệt phiếu RTV ${rtv.rtvNumber}.`
          : `Đã xuất trả hàng lỗi RTV ${rtv.rtvNumber} (OUTBOUND_RTV) & tự động phát hành Debit Note cấn trừ công nợ!`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'RTV & DEBIT NOTE', message: msg });
      await Promise.all([loadAll(), onRefresh()]);
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || `Thao tác ${step} trên RTV thất bại.`,
      });
    }
    setBusyKey(null);
  };

  const invoicesPag = usePagination(invoices, {
    defaultPageSize: 15,
  });
  const rtvsPag = usePagination(rtvs, {
    defaultPageSize: 10,
  });
  const debitNotesPag = usePagination(debitNotes, {
    defaultPageSize: 10,
  });

  return (
    <div data-testid="procurement-subtab-3way-rtv" className="space-y-6">
      {feedback ? (
        <div
          role="status"
          className={`rounded-2xl border px-4 py-3 text-xs ${
            feedback.kind === 'success'
              ? 'border-[#2E6B47]/35 bg-[#F2FBF6] text-[#1E4B32]'
              : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
          }`}
        >
          {feedback.message}
        </div>
      ) : null}

      {/* Section A: 3-Way Match Table */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6 text-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              3-Way Matching Engine · PO ↔ GRN (acceptedQty) ↔ Supplier VAT
              Invoice
            </p>
            <h3 className="font-editorial mt-0.5 text-3xl text-[#1C1410]">
              Đối chiếu 3 chiều Hóa đơn NCC ({invoices.length})
            </h3>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadAll()}
            className="rounded-full border border-[#B08A4A]/45 px-4 py-1.5 text-[#8A672C]"
          >
            {loading ? 'Đang tải...' : 'Làm mới'}
          </button>
        </div>

        <div className="mt-4 overflow-hidden rounded-2xl border border-[#B08A4A]/20">
          <div className="w-full overflow-x-auto">
            <table className="w-full min-w-[820px] text-left text-xs">
            <thead className="border-b border-[#B08A4A]/25 bg-[#F4EBDA]/65 text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
              <tr>
                <th className="px-3 py-2.5">Số HĐ / NCC</th>
                <th className="px-3 py-2.5">PO / GRN</th>
                <th className="px-3 py-2.5 text-right">Tiền hàng (Subtotal)</th>
                <th className="px-3 py-2.5 text-right">VAT / Tổng HĐ</th>
                <th className="px-3 py-2.5">Trạng thái 3-Way Match</th>
                <th className="px-3 py-2.5">Sai lệch (Variance Breakdown)</th>
                <th className="px-3 py-2.5 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#B08A4A]/15">
              {invoicesPag.paginatedItems.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-4 py-8 text-center text-[#7A6A5B]"
                  >
                    Chưa có hóa đơn VAT nào từ nhà cung cấp.
                  </td>
                </tr>
              ) : (
                invoicesPag.paginatedItems.map((inv) => {
                  const varianceObj = inv.matchVariance as
                    | Partial<ThreeWayMatchResult>
                    | null
                    | undefined;
                  const supplierSubtitle = `${inv.supplierName || inv.supplierId.slice(0, 10)} · ${inv.invoiceDate}${inv.taxCode ? ` · MST ${inv.taxCode}` : ''}`;
                  const varianceReasonText =
                    varianceObj?.reasons && varianceObj.reasons.length > 0
                      ? varianceObj.reasons.join('; ')
                      : '';
                  return (
                    <tr key={inv.id} className="hover:bg-[#FBF7EF]/70">
                      <td className="px-3 py-2.5 font-mono">
                        <strong className="whitespace-nowrap text-[#1C1410]">
                          {inv.invoiceNumber}
                        </strong>
                        <p
                          title={supplierSubtitle}
                          className="max-w-[220px] truncate font-sans text-[10.5px] text-[#7A6A5B]"
                        >
                          {supplierSubtitle}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] tabular-nums">
                        <p>{inv.poNumber || inv.poId.slice(0, 10)}</p>
                        {inv.grnNumber ? (
                          <p className="text-[10px] text-[#7A6A5B]">
                            GRN: {inv.grnNumber}
                          </p>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-[#1C1410]">
                        {FORMAT_VND(inv.subtotalVnd)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[11px] tabular-nums">
                        <p className="text-[#7A6A5B]">
                          VAT {inv.vatRatePct}%: {FORMAT_VND(inv.vatAmountVnd)}
                        </p>
                        <p className="font-semibold text-[#1C1410]">
                          {FORMAT_VND(inv.totalAmountVnd)}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <span
                          className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] ${MATCH_STATUS_STYLE[inv.matchStatus]}`}
                        >
                          {inv.matchStatus}
                        </span>
                        {inv.xmlValidationStatus &&
                        inv.xmlValidationStatus !== 'NOT_PROVIDED' ? (
                          <span
                            className={`mt-1 block w-fit whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[9.5px] font-semibold ${
                              inv.xmlValidationStatus === 'VALID'
                                ? 'border-[#2E6B47]/40 bg-[#EBF9F1] text-[#1E4B32]'
                                : inv.xmlValidationStatus === 'MISMATCH'
                                  ? 'border-[#D9822B]/50 bg-[#FFF6E5] text-[#9A5B13]'
                                  : 'border-[#8B2E2E]/45 bg-[#FFF5F4] text-[#8B2E2E]'
                            }`}
                          >
                            {inv.xmlValidationStatus === 'VALID'
                              ? 'XML TT 78 Hợp lệ'
                              : inv.xmlValidationStatus === 'MISMATCH'
                                ? 'Sai lệch XML'
                                : 'Lỗi cấu trúc XML'}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[10.5px] tabular-nums text-[#5C4B41]">
                        {varianceObj &&
                        typeof varianceObj.varianceVnd === 'number' ? (
                          <div>
                            <p
                              className={`whitespace-nowrap ${
                                varianceObj.varianceVnd !== 0
                                  ? 'font-semibold text-[#8B2E2E]'
                                  : 'text-[#1E4B32]'
                              }`}
                            >
                              Lệch tiền: {FORMAT_VND(varianceObj.varianceVnd)} ·
                              SL: {varianceObj.qtyVariance ?? 0}
                            </p>
                            {varianceReasonText ? (
                              <p
                                title={varianceReasonText}
                                className="max-w-[240px] truncate font-sans text-[10px] text-[#8B2E2E]"
                              >
                                {varianceReasonText}
                              </p>
                            ) : null}
                          </div>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right">
                        <button
                          type="button"
                          data-testid={`btn-3way-match-${inv.id}`}
                          disabled={busyKey === `match-${inv.id}`}
                          onClick={() => void handleRun3WayMatch(inv)}
                          className="shrink-0 whitespace-nowrap rounded-full bg-[#1C1410] px-3.5 py-1.5 text-[10px] font-medium uppercase text-[#EBCF8F] disabled:opacity-50"
                        >
                          {busyKey === `match-${inv.id}`
                            ? 'Đang đối chiếu...'
                            : 'Đối chiếu 3 chiều'}
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
          </div>
          <PaginationBar
            page={invoicesPag.page}
            pageSize={invoicesPag.pageSize}
            totalItems={invoicesPag.totalItems}
            onPageChange={invoicesPag.setPage}
            onPageSizeChange={invoicesPag.setPageSize}
            pageSizeOptions={invoicesPag.pageSizeOptions}
            itemLabel="hóa đơn"
          />
        </div>
      </section>

      {/* Section B: RTV & Auto-Issued Debit Notes */}
      <div className="grid gap-6 xl:grid-cols-2">
        <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="ledger-eyebrow text-[#8A672C]">
                Return-To-Vendor (RTV) · OUTBOUND_RTV từ damaged_qty
              </p>
              <h4 className="font-editorial mt-0.5 text-2xl text-[#1C1410]">
                Phiếu Xuất Trả Xưởng ({rtvs.length})
              </h4>
            </div>
            <button
              type="button"
              onClick={() => setShowRtvForm((prev) => !prev)}
              className="rounded-full bg-[#1C1410] px-4 py-1.5 text-[11px] font-medium text-[#EBCF8F]"
            >
              {showRtvForm ? 'Đóng form RTV' : '+ Tạo phiếu RTV'}
            </button>
          </div>

          {showRtvForm ? (
            <form
              onSubmit={handleCreateRtv}
              className="mt-4 space-y-3 rounded-2xl border border-[#B08A4A]/35 bg-[#FBF7EF] p-4"
            >
              <div className="grid gap-2.5 sm:grid-cols-2">
                <select
                  value={rtvSupplierId || suppliers[0]?.id || ''}
                  onChange={(e) => setRtvSupplierId(e.target.value)}
                  className="rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-1.5"
                >
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.code} · {s.name}
                    </option>
                  ))}
                </select>
                <select
                  value={rtvWarehouseCode}
                  onChange={(e) => setRtvWarehouseCode(e.target.value)}
                  className="rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-1.5 font-mono"
                >
                  {warehouses.map((w) => (
                    <option key={w.code} value={w.code}>
                      {w.code}
                    </option>
                  ))}
                </select>
                <select
                  value={rtvSkuId || uniqueSkus[0]?.skuId || ''}
                  onChange={(e) => setRtvSkuId(e.target.value)}
                  className="rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-1.5 font-mono"
                >
                  {uniqueSkus.map((s) => (
                    <option key={s.skuId} value={s.skuId}>
                      {s.skuCode || s.skuId}
                    </option>
                  ))}
                </select>
                <select
                  value={rtvGrnId}
                  onChange={(e) => setRtvGrnId(e.target.value)}
                  className="rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-1.5 font-mono"
                >
                  <option value="">GRN liên quan (tùy chọn)</option>
                  {goodsReceipts.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.grnNumber} (Lỗi: {g.totalRejectedQty})
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min={1}
                  value={rtvQty}
                  onChange={(e) => setRtvQty(Number(e.target.value))}
                  placeholder="SL trả"
                  className="rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-1.5 font-mono"
                />
                <input
                  type="text"
                  value={rtvDefectCode}
                  onChange={(e) => setRtvDefectCode(e.target.value)}
                  placeholder="Mã lỗi (VD: STITCH_DEFECT)"
                  className="rounded-xl border border-[#B08A4A]/35 bg-white px-2.5 py-1.5 font-mono"
                />
              </div>
              <input
                type="text"
                required
                value={rtvReason}
                onChange={(e) => setRtvReason(e.target.value)}
                className="w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-1.5"
              />
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={busyKey === 'create-rtv'}
                  className="rounded-full bg-[#1C1410] px-4 py-1.5 font-medium text-[#EBCF8F]"
                >
                  {busyKey === 'create-rtv' ? 'Đang tạo...' : 'Lưu phiếu RTV'}
                </button>
              </div>
            </form>
          ) : null}

          <div className="mt-4 space-y-2.5">
            {rtvs.length === 0 ? (
              <p className="rounded-2xl bg-[#FBF7EF] p-6 text-center text-[#7A6A5B]">
                Chưa có phiếu xuất trả hàng lỗi RTV nào.
              </p>
            ) : (
              rtvsPag.paginatedItems.map((rtv) => (
                <article
                  key={rtv.id}
                  className="rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/75 p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <strong className="whitespace-nowrap font-mono tabular-nums text-[#1C1410]">
                        {rtv.rtvNumber}
                      </strong>
                      <span
                        className={`whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[10px] ${RTV_STATUS_STYLE[rtv.status]}`}
                      >
                        {rtv.status}
                      </span>
                    </div>
                    <div className="flex shrink-0 gap-1.5">
                      {rtv.status === RtvStatus.DRAFT ? (
                        <button
                          type="button"
                          disabled={busyKey === `rtv-approve-${rtv.id}`}
                          onClick={() => void handleRtvStep(rtv, 'approve')}
                          className="shrink-0 whitespace-nowrap rounded-full border border-[#1C1410] bg-white px-3 py-1 text-[10px] font-medium"
                        >
                          Duyệt RTV
                        </button>
                      ) : null}
                      {rtv.status === RtvStatus.DRAFT ||
                      rtv.status === RtvStatus.APPROVED ? (
                        <button
                          type="button"
                          disabled={busyKey === `rtv-ship-${rtv.id}`}
                          onClick={() => void handleRtvStep(rtv, 'ship')}
                          className="shrink-0 whitespace-nowrap rounded-full bg-[#8B2E2E] px-3 py-1 text-[10px] font-medium text-white"
                        >
                          Xuất trả &amp; Phát Debit Note
                        </button>
                      ) : null}
                    </div>
                  </div>
                  <p className="mt-1 font-mono text-[11px] tabular-nums text-[#5C4B41]">
                    Kho: {rtv.warehouseCode} · SL trả: {rtv.totalReturnQty}
                    {showCostData && typeof rtv.totalReturnValueVnd === 'number'
                      ? ` · Giá trị: ${FORMAT_VND(rtv.totalReturnValueVnd)}`
                      : ''}
                  </p>
                  <p title={rtv.reason} className="mt-0.5 truncate text-[11px] text-[#7A6A5B]">
                    {rtv.reason}
                  </p>
                </article>
              ))
            )}
          </div>
          <PaginationBar
            page={rtvsPag.page}
            pageSize={rtvsPag.pageSize}
            totalItems={rtvsPag.totalItems}
            onPageChange={rtvsPag.setPage}
            onPageSizeChange={rtvsPag.setPageSize}
            pageSizeOptions={rtvsPag.pageSizeOptions}
            itemLabel="phiếu RTV"
            compact
            className="mt-3 rounded-2xl border border-[#B08A4A]/20"
          />
        </section>

        {/* Auto-Issued Supplier Debit Notes */}
        <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6 text-xs">
          <p className="ledger-eyebrow text-[#8A672C]">
            Supplier Debit Notes · Tự động cấn trừ Công nợ AP
          </p>
          <h4 className="font-editorial mt-0.5 text-2xl text-[#1C1410]">
            Phiếu Ghi Nợ / Bù Trừ NCC ({debitNotes.length})
          </h4>
          <div className="mt-4 space-y-2.5">
            {debitNotes.length === 0 ? (
              <p className="rounded-2xl bg-[#FBF7EF] p-6 text-center text-[#7A6A5B]">
                Chưa có Debit Note nào được phát hành.
              </p>
            ) : (
              debitNotesPag.paginatedItems.map((dn) => (
                <article
                  key={dn.id}
                  className="rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/75 p-3.5"
                >
                  <div className="flex items-center justify-between gap-2 font-mono">
                    <strong className="whitespace-nowrap tabular-nums text-[#1C1410]">
                      {dn.debitNoteNumber}
                    </strong>
                    <span className="whitespace-nowrap rounded-full border border-[#2E6B47]/40 bg-[#F2FBF6] px-2.5 py-0.5 text-[10px] font-semibold text-[#1E4B32]">
                      {dn.status}
                    </span>
                  </div>
                  <p className="mt-1 font-mono text-sm font-bold tabular-nums text-[#8B2E2E]">
                    -{FORMAT_VND(dn.amountVnd)}
                  </p>
                  <p title={dn.reason} className="mt-0.5 truncate text-[11px] tabular-nums text-[#5C4B41]">
                    {dn.reason} · {formatDateTime(dn.createdAt)}
                  </p>
                </article>
              ))
            )}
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
            className="mt-3 rounded-2xl border border-[#B08A4A]/20"
          />
        </section>
      </div>
    </div>
  );
}
