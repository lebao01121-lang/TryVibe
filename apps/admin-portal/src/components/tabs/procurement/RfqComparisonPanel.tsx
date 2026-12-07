'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  RfqStatus,
  type RfqRequestDTO,
  type StockLevelAdminDto,
  type WarehouseDto,
} from '@atelier/contracts';
import { adminFetch, extractList } from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  FORMAT_VND,
  RFQ_STATUS_STYLE,
  formatDateTime,
  type ExtendedSupplier,
} from './procurement-utils';

export interface RfqComparisonPanelProps {
  suppliers: readonly ExtendedSupplier[];
  warehouses: readonly WarehouseDto[];
  uniqueSkus: readonly StockLevelAdminDto[];
  onAwarded: () => Promise<void>;
}

interface RfqLineDraft {
  rowId: string;
  skuId: string;
  skuCode: string;
  requestedQty: number;
  targetUnitCostVnd: number;
}

export function RfqComparisonPanel({
  suppliers,
  warehouses,
  uniqueSkus,
  onAwarded,
}: RfqComparisonPanelProps) {
  const [rfqs, setRfqs] = useState<RfqRequestDTO[]>([]);
  const [selectedRfq, setSelectedRfq] = useState<RfqRequestDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Create RFQ form
  const [showCreate, setShowCreate] = useState(false);
  const [title, setTitle] = useState('Mời chào giá BST Thu Đông 2026');
  const [warehouseCode, setWarehouseCode] = useState(
    warehouses[0]?.code || 'CENTRAL_WH',
  );
  const [targetDeliveryDate, setTargetDeliveryDate] = useState(() =>
    new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10),
  );
  const [quoteDeadlineAt, setQuoteDeadlineAt] = useState(() =>
    new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10),
  );
  const [invitedSupplierIds, setInvitedSupplierIds] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<RfqLineDraft[]>([
    {
      rowId: 'rfq-1',
      skuId: uniqueSkus[0]?.skuId ?? '',
      skuCode: uniqueSkus[0]?.skuCode ?? '',
      requestedQty: 40,
      targetUnitCostVnd: 580_000,
    },
  ]);

  useEffect(() => {
    if (invitedSupplierIds.length === 0 && suppliers.length > 0) {
      setInvitedSupplierIds(suppliers.slice(0, 2).map((s) => s.id));
    }
  }, [suppliers, invitedSupplierIds.length]);

  useEffect(() => {
    if (lines.length === 1 && !lines[0]?.skuId && uniqueSkus.length > 0) {
      setLines([
        {
          rowId: 'rfq-1',
          skuId: uniqueSkus[0]!.skuId,
          skuCode: uniqueSkus[0]!.skuCode || uniqueSkus[0]!.skuId,
          requestedQty: 40,
          targetUnitCostVnd: 580_000,
        },
      ]);
    }
  }, [uniqueSkus, lines]);

  const loadRfqs = useCallback(async () => {
    setLoading(true);
    const res = await adminFetch<unknown>('/api/v1/admin/procurement/rfqs');
    if (res.ok) {
      const list = extractList<RfqRequestDTO>(res.data, ['items', 'rfqs']);
      setRfqs(list);
      if (list.length > 0 && !selectedRfq) {
        const detail = await adminFetch<RfqRequestDTO>(
          `/api/v1/admin/procurement/rfqs/${encodeURIComponent(list[0]!.id)}`,
        );
        setSelectedRfq(detail.ok && detail.data ? detail.data : list[0]!);
      }
    }
    setLoading(false);
  }, [selectedRfq]);

  useEffect(() => {
    void loadRfqs();
  }, [loadRfqs]);

  const handleSelectRfq = async (rfq: RfqRequestDTO) => {
    setSelectedRfq(rfq);
    const res = await adminFetch<RfqRequestDTO>(
      `/api/v1/admin/procurement/rfqs/${encodeURIComponent(rfq.id)}`,
    );
    if (res.ok && res.data) {
      setSelectedRfq(res.data);
    }
  };

  const toggleSupplierInvite = (supId: string) => {
    setInvitedSupplierIds((prev) =>
      prev.includes(supId)
        ? prev.filter((id) => id !== supId)
        : [...prev, supId],
    );
  };

  const handleCreateRfq = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (invitedSupplierIds.length === 0) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng chọn ít nhất 1 Nhà cung cấp để mời chào giá.',
      });
      return;
    }
    const validLines = lines.filter((l) => l.skuId && l.requestedQty > 0);
    if (validLines.length === 0) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng chọn ít nhất 1 SKU cần mời báo giá.',
      });
      return;
    }

    setBusyKey('create-rfq');
    setFeedback(null);

    const res = await adminFetch<RfqRequestDTO>(
      '/api/v1/admin/procurement/rfqs',
      {
        method: 'POST',
        body: JSON.stringify({
          title: title.trim(),
          warehouseCode,
          targetDeliveryDate,
          quoteDeadlineAt: `${quoteDeadlineAt}T17:00:00.000Z`,
          invitedSupplierIds,
          note: note.trim() || undefined,
          publishImmediately: true,
          items: validLines.map((l) => ({
            skuId: l.skuId,
            skuCode: l.skuCode || undefined,
            requestedQty: l.requestedQty,
            targetUnitCostVnd: l.targetUnitCostVnd || undefined,
          })),
        }),
      },
    );

    if (res.ok && res.data) {
      const msg = `Đã tạo & phát hành ${res.data.rfqNumber} tới ${invitedSupplierIds.length} nhà cung cấp.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'PHÁT HÀNH RFQ', message: msg });
      setShowCreate(false);
      setSelectedRfq(res.data);
      await loadRfqs();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Tạo RFQ thất bại.',
      });
    }
    setBusyKey(null);
  };

  const handleAwardQuote = async (rfqId: string, quoteId: string) => {
    setBusyKey(`award-${quoteId}`);
    setFeedback(null);
    const res = await adminFetch<{ poNumber?: string }>(
      `/api/v1/admin/procurement/rfqs/${encodeURIComponent(rfqId)}/award`,
      {
        method: 'POST',
        body: JSON.stringify({
          quoteId,
          note: 'Trao thầu tự động tạo PO từ bảng so sánh báo giá Admin Portal',
        }),
      },
    );
    if (res.ok) {
      const msg = `Đã trao thầu & tự động sinh PO ${res.data?.poNumber || '(CHO_NCC_XAC_NHAN)'} từ báo giá được chọn.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'AWARD RFQ → PO', message: msg });
      await loadRfqs();
      if (selectedRfq) await handleSelectRfq(selectedRfq);
      await onAwarded();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Trao thầu RFQ thất bại.',
      });
    }
    setBusyKey(null);
  };

  const handlePublishRfq = async (rfqId: string) => {
    setBusyKey(`pub-${rfqId}`);
    const res = await adminFetch<RfqRequestDTO>(
      `/api/v1/admin/procurement/rfqs/${encodeURIComponent(rfqId)}/publish`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (res.ok && res.data) {
      setSelectedRfq(res.data);
      emitPortalToast({
        kind: 'success',
        title: 'MỞ MỜI BÁO GIÁ',
        message: `Đã phát hành ${res.data.rfqNumber} sang Partner Portal.`,
      });
      await loadRfqs();
    }
    setBusyKey(null);
  };

  const sortedQuotes = useMemo(
    () =>
      [...(selectedRfq?.quotes ?? [])].sort(
        (a, b) => a.totalQuotedVnd - b.totalQuotedVnd,
      ),
    [selectedRfq?.quotes],
  );
  const bestQuoteId = sortedQuotes[0]?.id ?? null;

  const rfqsPag = usePagination(rfqs, {
    defaultPageSize: 10,
  });
  const quotesPag = usePagination(sortedQuotes, {
    defaultPageSize: 15,
    resetDeps: [selectedRfq?.id],
  });

  return (
    <div data-testid="procurement-subtab-rfq" className="space-y-6">
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6 text-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              Request for Quotation (RFQ) · Side-by-Side Comparison · 1-Click
              Award → PO
            </p>
            <h3 className="font-editorial mt-0.5 text-3xl text-[#1C1410]">
              Yêu cầu Báo giá &amp; So sánh NCC ({rfqs.length})
            </h3>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              data-testid="btn-toggle-create-rfq"
              onClick={() => setShowCreate((prev) => !prev)}
              className="rounded-full bg-[#1C1410] px-4 py-2 text-xs font-medium text-[#EBCF8F]"
            >
              {showCreate ? 'Đóng form RFQ' : '+ Tạo & Gửi RFQ mới'}
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadRfqs()}
              className="rounded-full border border-[#B08A4A]/45 px-4 py-2 text-xs text-[#8A672C]"
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
          </div>
        </div>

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

        {showCreate ? (
          <form
            onSubmit={handleCreateRfq}
            className="mt-4 space-y-4 rounded-2xl border border-[#B08A4A]/35 bg-[#FBF7EF] p-5"
          >
            <div className="grid gap-3 md:grid-cols-4">
              <label className="block md:col-span-2">
                <span className="text-[10px] uppercase text-[#8A672C]">
                  Tiêu đề gói mời chào giá *
                </span>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2"
                />
              </label>
              <label className="block">
                <span className="text-[10px] uppercase text-[#8A672C]">
                  Kho nhận
                </span>
                <select
                  value={warehouseCode}
                  onChange={(e) => setWarehouseCode(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
                >
                  {warehouses.map((w) => (
                    <option key={w.code} value={w.code}>
                      {w.code}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="text-[10px] uppercase text-[#8A672C]">
                  Hạn nộp báo giá
                </span>
                <input
                  type="date"
                  required
                  value={quoteDeadlineAt}
                  onChange={(e) => setQuoteDeadlineAt(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
                />
              </label>
            </div>

            <div className="grid gap-3 md:grid-cols-3">
              <label className="block">
                <span className="text-[10px] uppercase text-[#8A672C]">
                  Ngày mục tiêu giao hàng
                </span>
                <input
                  type="date"
                  required
                  value={targetDeliveryDate}
                  onChange={(e) => setTargetDeliveryDate(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
                />
              </label>
              <label className="block md:col-span-2">
                <span className="text-[10px] uppercase text-[#8A672C]">
                  Ghi chú yêu cầu kỹ thuật / chất liệu
                </span>
                <input
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="VD: Yêu cầu lụa tơ tằm Bảo Lộc loại 1, đóng gói từng chiếc..."
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2"
                />
              </label>
            </div>

            <div>
              <span className="text-[10px] font-semibold uppercase text-[#8A672C]">
                Chọn nhiều Nhà cung cấp mời báo giá ({invitedSupplierIds.length}{' '}
                đã chọn)
              </span>
              <div className="mt-2 flex flex-wrap gap-2">
                {suppliers.map((s) => {
                  const selected = invitedSupplierIds.includes(s.id);
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => toggleSupplierInvite(s.id)}
                      className={`rounded-full px-3.5 py-1.5 font-medium ${
                        selected
                          ? 'bg-[#1C1410] text-[#EBCF8F]'
                          : 'border border-[#B08A4A]/35 bg-white text-[#5C4B41]'
                      }`}
                    >
                      {selected ? '✓ ' : ''}
                      {s.code} · {s.name}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* SKU Lines */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase text-[#8A672C]">
                  Dòng SKU mời báo giá ({lines.length})
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setLines((prev) => [
                      ...prev,
                      {
                        rowId: `rfq-${Date.now()}`,
                        skuId: uniqueSkus[0]?.skuId ?? '',
                        skuCode: uniqueSkus[0]?.skuCode ?? '',
                        requestedQty: 25,
                        targetUnitCostVnd: 550_000,
                      },
                    ])
                  }
                  className="rounded-full border border-[#1C1410] bg-white px-3 py-1 text-[11px]"
                >
                  + Thêm dòng SKU
                </button>
              </div>
              {lines.map((line) => (
                <div
                  key={line.rowId}
                  className="grid gap-2 rounded-xl border border-[#B08A4A]/25 bg-white p-2.5 sm:grid-cols-[2fr_0.8fr_1fr_auto]"
                >
                  <select
                    value={line.skuId}
                    onChange={(e) => {
                      const found = uniqueSkus.find(
                        (s) => s.skuId === e.target.value,
                      );
                      setLines((prev) =>
                        prev.map((x) =>
                          x.rowId === line.rowId
                            ? {
                                ...x,
                                skuId: e.target.value,
                                skuCode: found?.skuCode || e.target.value,
                              }
                            : x,
                        ),
                      );
                    }}
                    className="rounded-lg border border-[#B08A4A]/35 bg-[#FBF7EF] px-2.5 py-1.5 font-mono"
                  >
                    {uniqueSkus.map((s) => (
                      <option key={s.skuId} value={s.skuId}>
                        {s.skuCode || s.skuId}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    min={1}
                    value={line.requestedQty}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((x) =>
                          x.rowId === line.rowId
                            ? { ...x, requestedQty: Number(e.target.value) }
                            : x,
                        ),
                      )
                    }
                    className="rounded-lg border border-[#B08A4A]/35 bg-[#FBF7EF] px-2.5 py-1.5 font-mono"
                  />
                  <input
                    type="number"
                    min={0}
                    step={5000}
                    value={line.targetUnitCostVnd}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((x) =>
                          x.rowId === line.rowId
                            ? { ...x, targetUnitCostVnd: Number(e.target.value) }
                            : x,
                        ),
                      )
                    }
                    placeholder="Giá mục tiêu (₫)"
                    className="rounded-lg border border-[#B08A4A]/35 bg-[#FBF7EF] px-2.5 py-1.5 font-mono"
                  />
                  <button
                    type="button"
                    disabled={lines.length <= 1}
                    onClick={() =>
                      setLines((prev) =>
                        prev.filter((x) => x.rowId !== line.rowId),
                      )
                    }
                    className="rounded-lg border border-[#8B2E2E]/40 px-2.5 text-[#8B2E2E] disabled:opacity-35"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-[#5C4B41]"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={busyKey === 'create-rfq'}
                className="rounded-full bg-[#1C1410] px-6 py-2 font-medium uppercase tracking-[0.14em] text-[#EBCF8F]"
              >
                {busyKey === 'create-rfq'
                  ? 'Đang phát hành...'
                  : 'Tạo & Mời Báo Giá'}
              </button>
            </div>
          </form>
        ) : null}

        {/* RFQ Selector Pills */}
        <div className="mt-5 flex flex-wrap gap-2">
          {rfqsPag.paginatedItems.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => void handleSelectRfq(r)}
              className={`rounded-2xl border px-3.5 py-2 text-left transition-colors ${
                selectedRfq?.id === r.id
                  ? 'border-[#1C1410] bg-[#1C1410] text-[#FBF7EF]'
                  : 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#1C1410] hover:border-[#8A672C]'
              }`}
            >
              <div className="flex items-center gap-2">
                <span className="whitespace-nowrap font-mono font-bold tabular-nums">
                  {r.rfqNumber}
                </span>
                <span
                  className={`whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[9.5px] ${RFQ_STATUS_STYLE[r.status]}`}
                >
                  {r.status}
                </span>
              </div>
              <p title={r.title} className="mt-0.5 max-w-[220px] truncate text-[11px] opacity-85">
                {r.title}
              </p>
            </button>
          ))}
        </div>
        <PaginationBar
          page={rfqsPag.page}
          pageSize={rfqsPag.pageSize}
          totalItems={rfqsPag.totalItems}
          onPageChange={rfqsPag.setPage}
          onPageSizeChange={rfqsPag.setPageSize}
          pageSizeOptions={rfqsPag.pageSizeOptions}
          itemLabel="gói RFQ"
          compact
          className="mt-3 rounded-2xl border border-[#B08A4A]/20"
        />

        {/* Side-by-Side Quote Comparison Table */}
        {selectedRfq ? (
          <div className="mt-6 space-y-4 border-t border-[#B08A4A]/20 pt-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h4 className="font-editorial text-2xl text-[#1C1410]">
                  {selectedRfq.rfqNumber} · {selectedRfq.title}
                </h4>
                <p className="font-mono text-[11px] text-[#7A6A5B]">
                  Kho: {selectedRfq.warehouseCode} · Giao dự kiến:{' '}
                  {selectedRfq.targetDeliveryDate} · Hạn báo giá:{' '}
                  {formatDateTime(selectedRfq.quoteDeadlineAt)} · Mời{' '}
                  {selectedRfq.invitedSupplierIds.length} NCC
                  {selectedRfq.awardedPoNumber
                    ? ` · ✓ Đã trao thầu → PO ${selectedRfq.awardedPoNumber}`
                    : ''}
                </p>
              </div>
              {selectedRfq.status === RfqStatus.DRAFT ? (
                <button
                  type="button"
                  disabled={busyKey === `pub-${selectedRfq.id}`}
                  onClick={() => void handlePublishRfq(selectedRfq.id)}
                  className="rounded-full bg-[#1C1410] px-4 py-1.5 text-xs font-medium text-[#EBCF8F]"
                >
                  Phát hành RFQ
                </button>
              ) : null}
            </div>

            <div className="overflow-hidden rounded-2xl border border-[#B08A4A]/20">
              <div className="w-full overflow-x-auto">
                <table className="w-full min-w-[760px] text-left text-xs">
                <thead className="border-b border-[#B08A4A]/25 bg-[#F4EBDA]/65 text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                  <tr>
                    <th className="px-3.5 py-2.5">Nhà cung cấp</th>
                    <th className="px-3.5 py-2.5 text-right">Tổng giá chào</th>
                    <th className="px-3.5 py-2.5 text-center">Lead Time</th>
                    <th className="px-3.5 py-2.5">Điều khoản TT</th>
                    <th className="px-3.5 py-2.5">Chi tiết đơn giá SKU</th>
                    <th className="px-3.5 py-2.5">Trạng thái</th>
                    <th className="px-3.5 py-2.5 text-right">Trao thầu</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#B08A4A]/15">
                  {quotesPag.paginatedItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className="px-4 py-8 text-center text-[#7A6A5B]"
                      >
                        Chưa có Nhà cung cấp nào nộp báo giá cho{' '}
                        {selectedRfq.rfqNumber}.
                      </td>
                    </tr>
                  ) : (
                    quotesPag.paginatedItems.map((quote) => {
                      const isBestPrice = quote.id === bestQuoteId;
                      const supplierDisplay = quote.supplierName || quote.supplierId;
                      const canAward =
                        selectedRfq.status !== RfqStatus.RFQ_AWARDED &&
                        selectedRfq.status !== RfqStatus.CANCELLED &&
                        quote.status !== 'REJECTED';
                      return (
                        <tr
                          key={quote.id}
                          className={
                            isBestPrice
                              ? 'bg-[#F2FBF6]/65'
                              : 'hover:bg-[#FBF7EF]/70'
                          }
                        >
                          <td className="px-3.5 py-3">
                            <p
                              title={supplierDisplay}
                              className="max-w-[200px] truncate font-semibold text-[#1C1410]"
                            >
                              {supplierDisplay}
                            </p>
                            {isBestPrice ? (
                              <span className="whitespace-nowrap rounded-full bg-[#1E4B32] px-2 py-0.5 font-mono text-[9.5px] text-white">
                                Giá tốt nhất
                              </span>
                            ) : null}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono font-bold tabular-nums text-[#1C1410]">
                            {FORMAT_VND(quote.totalQuotedVnd)}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-center font-mono tabular-nums">
                            {quote.leadTimeDays} ngày
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 font-mono">
                            {quote.paymentTermCode || 'NET_30'}
                          </td>
                          <td className="px-3.5 py-3 font-mono text-[10.5px] tabular-nums text-[#5C4B41]">
                            {quote.items.map((it, i) => (
                              <p key={it.id || i} className="whitespace-nowrap">
                                {it.skuCode || it.skuId.slice(0, 10)}: SL{' '}
                                {it.quotedQty} × {FORMAT_VND(it.unitCostVnd)}
                              </p>
                            ))}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 font-mono text-[10.5px]">
                            {quote.status}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right">
                            {canAward ? (
                              <button
                                type="button"
                                data-testid={`btn-award-quote-${quote.id}`}
                                disabled={busyKey === `award-${quote.id}`}
                                onClick={() =>
                                  void handleAwardQuote(
                                    selectedRfq.id,
                                    quote.id,
                                  )
                                }
                                className="shrink-0 whitespace-nowrap rounded-full bg-[#1C1410] px-4 py-1.5 text-[10px] font-medium uppercase tracking-[0.12em] text-[#EBCF8F] hover:opacity-90 disabled:opacity-50"
                              >
                                {busyKey === `award-${quote.id}`
                                  ? 'Đang tạo PO...'
                                  : 'Award → Tạo PO'}
                              </button>
                            ) : quote.status === 'AWARDED' ? (
                              <span className="whitespace-nowrap font-mono text-[10.5px] font-semibold text-[#1E4B32]">
                                ✓ Đã trao thầu
                              </span>
                            ) : (
                              '—'
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
              </div>
              <PaginationBar
                page={quotesPag.page}
                pageSize={quotesPag.pageSize}
                totalItems={quotesPag.totalItems}
                onPageChange={quotesPag.setPage}
                onPageSizeChange={quotesPag.setPageSize}
                pageSizeOptions={quotesPag.pageSizeOptions}
                itemLabel="báo giá"
              />
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
