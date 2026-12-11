'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import {
  CodSettlementMatchStatus,
  Permission,
  ShippingMethod,
  canReadCostPrice,
  hasPermission,
  type CodSettlementBatchDTO,
  type Role,
} from '@atelier/contracts';
import { AnimatedTelemetryNumber } from '@atelier/motion-kit';
import { adminFetch, extractList } from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '../../PaginationBar';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  COD_LINE_MATCH_STYLE,
  FORMAT_VND,
  SHIPPING_METHOD_LABELS,
  formatDateTime,
} from './order-utils';

export interface CodSettlementPanelProps {
  roles: readonly Role[];
  onRefreshOrders: () => Promise<void>;
}

const SAMPLE_CSV = `trackingCode,actualCodVnd,actualFeeVnd,note
VTP-2026-0001,2450000,32000,Đối soát COD kỳ 1
GHN-2026-0002,1890000,28000,Đối soát COD kỳ 1`;

export function CodSettlementPanel({
  roles,
  onRefreshOrders,
}: CodSettlementPanelProps) {
  const canReconcile = hasPermission(roles, Permission.ORDER_COD_RECONCILE);
  const showCostData = canReadCostPrice(roles);

  const [batches, setBatches] = useState<CodSettlementBatchDTO[]>([]);
  const [selectedBatch, setSelectedBatch] =
    useState<CodSettlementBatchDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Import form state
  const [carrier, setCarrier] = useState<ShippingMethod>(
    ShippingMethod.VIETTEL_POST,
  );
  const [statementRef, setStatementRef] = useState(
    () => `COD-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`,
  );
  const [importMode, setImportMode] = useState<'CSV' | 'JSON'>('CSV');
  const [rawContent, setRawContent] = useState('');
  const [fileName, setFileName] = useState('');
  const [autoConfirmMatched, setAutoConfirmMatched] = useState(true);
  const [note, setNote] = useState('');

  // Line status filter
  const [lineFilter, setLineFilter] = useState<
    'ALL' | CodSettlementMatchStatus
  >('ALL');

  const loadBatches = useCallback(async () => {
    setLoading(true);
    const res = await adminFetch<unknown>('/api/v1/admin/cod-settlements');
    if (res.ok) {
      const list = extractList<CodSettlementBatchDTO>(res.data, [
        'items',
        'batches',
        'list',
      ]);
      setBatches(list);
      if (list.length > 0 && !selectedBatch) {
        setSelectedBatch(list[0]!);
      }
    } else if (res.status === 403) {
      setFeedback({
        kind: 'error',
        message:
          'Vai trò hiện tại không có quyền Đối soát COD (order.cod.reconcile — chỉ dành cho Quản trị cao nhất).',
      });
    }
    setLoading(false);
  }, [selectedBatch]);

  useEffect(() => {
    void loadBatches();
  }, [loadBatches]);

  const handleSelectBatch = async (batch: CodSettlementBatchDTO) => {
    setSelectedBatch(batch);
    const res = await adminFetch<CodSettlementBatchDTO>(
      `/api/v1/admin/cod-settlements/${encodeURIComponent(batch.id)}`,
    );
    if (res.ok && res.data) {
      setSelectedBatch(res.data);
    }
  };

  const handleFileUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    const text = await file.text();
    setRawContent(text);
    if (file.name.toLowerCase().endsWith('.json')) {
      setImportMode('JSON');
    } else {
      setImportMode('CSV');
    }
    event.target.value = '';
  };

  const handleImport = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canReconcile) return;
    if (!rawContent.trim()) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng tải tệp hoặc dán nội dung bảng kê COD (CSV/JSON).',
      });
      return;
    }

    setImporting(true);
    setFeedback(null);

    let payload: Record<string, unknown>;
    if (importMode === 'JSON') {
      try {
        const parsed = JSON.parse(rawContent);
        const lines = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.lines)
            ? parsed.lines
            : [];
        if (lines.length === 0) {
          setFeedback({
            kind: 'error',
            message:
              'JSON không hợp lệ: cần mảng dòng [{ trackingCode, actualCodVnd, actualFeeVnd }].',
          });
          setImporting(false);
          return;
        }
        payload = {
          carrier,
          statementRef: statementRef.trim() || undefined,
          fileName: fileName || 'statement.json',
          lines,
          autoConfirmMatched,
          note: note.trim() || undefined,
        };
      } catch {
        setFeedback({
          kind: 'error',
          message: 'Không thể đọc chuỗi JSON. Vui lòng kiểm tra cú pháp.',
        });
        setImporting(false);
        return;
      }
    } else {
      payload = {
        carrier,
        statementRef: statementRef.trim() || undefined,
        fileName: fileName || 'statement.csv',
        csvContent: rawContent,
        autoConfirmMatched,
        note: note.trim() || undefined,
      };
    }

    const res = await adminFetch<CodSettlementBatchDTO>(
      '/api/v1/admin/cod-settlements/import',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );

    if (res.ok && res.data) {
      const batch = res.data;
      setSelectedBatch(batch);
      const msg = `Đã đối soát lô ${batch.batchCode}: ${batch.matchedCount} khớp, ${batch.mismatchCount} lệch tiền, ${batch.notFoundCount} không tìm thấy.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'ĐỐI SOÁT COD', message: msg });
      await loadBatches();
      await onRefreshOrders();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          'Import đối soát COD thất bại. Kiểm tra quyền order.cod.reconcile và định dạng bảng kê.',
      });
    }
    setImporting(false);
  };

  const handleConfirmSettlement = async (batch: CodSettlementBatchDTO) => {
    if (!canReconcile || !batch.lines || batch.lines.length === 0) return;
    setImporting(true);
    setFeedback(null);
    const res = await adminFetch<CodSettlementBatchDTO>(
      '/api/v1/admin/cod-settlements/import',
      {
        method: 'POST',
        body: JSON.stringify({
          carrier: batch.carrier,
          statementRef: `${batch.statementRef || batch.batchCode}-CONFIRMED`,
          fileName: batch.fileName || undefined,
          autoConfirmMatched: true,
          note: 'Xác nhận chốt đối soát COD & chuyển giao dịch sang SUCCEEDED',
          lines: batch.lines.map((l) => ({
            trackingCode: l.trackingCode,
            orderCode: l.orderCode || undefined,
            actualCodVnd: l.actualCodVnd,
            actualFeeVnd: l.actualFeeVnd ?? 0,
            note: l.note || undefined,
          })),
        }),
      },
    );
    if (res.ok && res.data) {
      setSelectedBatch(res.data);
      emitPortalToast({
        kind: 'success',
        title: 'CHỐT ĐỐI SOÁT COD',
        message: `Đã chốt đối soát lô ${res.data.batchCode} (${res.data.matchedCount} vận đơn COD_REMITTED).`,
      });
      await loadBatches();
      await onRefreshOrders();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Chốt đối soát COD thất bại.',
      });
    }
    setImporting(false);
  };

  const filteredLines = useMemo(() => {
    const lines = selectedBatch?.lines ?? [];
    if (lineFilter === 'ALL') return lines;
    return lines.filter((l) => l.matchStatus === lineFilter);
  }, [selectedBatch, lineFilter]);

  const batchesPag = usePagination(batches, {
    defaultPageSize: 10,
  });

  const linesPag = usePagination(filteredLines, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [selectedBatch?.id, lineFilter],
  });

  return (
    <div data-testid="cod-settlement-panel" className="space-y-6">
      {/* Import Form */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              Đối soát tiền thu hộ hãng vận chuyển
            </p>
            <h3 className="font-editorial mt-1 text-2xl text-[#1C1410]">
              Đối soát thu hộ COD (CSV / JSON)
            </h3>
            <p className="mt-1 text-xs text-[#7A6A5B]">
              Nhập bảng kê tiền thu hộ từ GHN, GHTK, AhaMove hoặc ViettelPost để
              tự động so khớp với đơn hàng, phát hiện lệch tiền và chốt thu về
              sổ quỹ.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setImportMode('CSV');
              setRawContent(SAMPLE_CSV);
            }}
            className="rounded-full border border-[#B08A4A]/45 px-3.5 py-1.5 text-xs text-[#8A672C] hover:bg-[#F4EBDA]"
          >
            Chèn mẫu CSV
          </button>
        </div>

        {feedback ? (
          <div
            role="status"
            className={`mt-4 rounded-2xl border px-4 py-3 text-xs ${
              feedback.kind === 'success'
                ? 'border-[#2E6B47]/35 bg-[#F2FBF6] text-[#1E4B32]'
                : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
            }`}
          >
            {feedback.message}
          </div>
        ) : null}

        {canReconcile ? (
          <form onSubmit={handleImport} className="mt-5 space-y-4 text-xs">
            <div className="grid gap-3 md:grid-cols-4">
              <label className="block">
                <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                  Hãng vận chuyển
                </span>
                <select
                  value={carrier}
                  onChange={(e) => setCarrier(e.target.value as ShippingMethod)}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 text-xs"
                >
                  {(
                    [
                      ShippingMethod.VIETTEL_POST,
                      ShippingMethod.GHN,
                      ShippingMethod.GHTK,
                      ShippingMethod.AHAMOVE_2H,
                    ] as const
                  ).map((c) => (
                    <option key={c} value={c}>
                      {SHIPPING_METHOD_LABELS[c]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                  Mã kỳ đối soát
                </span>
                <input
                  type="text"
                  value={statementRef}
                  onChange={(e) => setStatementRef(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 font-mono text-xs"
                />
              </label>

              <label className="block">
                <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                  Định dạng dữ liệu
                </span>
                <select
                  value={importMode}
                  onChange={(e) =>
                    setImportMode(e.target.value as 'CSV' | 'JSON')
                  }
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 font-mono text-xs"
                >
                  <option value="CSV">CSV (trackingCode,actualCodVnd,...)</option>
                  <option value="JSON">JSON (lines[])</option>
                </select>
              </label>

              <label className="flex flex-col justify-end">
                <span className="cursor-pointer rounded-xl border border-dashed border-[#B08A4A]/55 bg-[#FBF7EF] px-3 py-2 text-center font-medium text-[#1C1410] hover:bg-[#F4EBDA]">
                  {fileName ? `Tệp: ${fileName}` : '↑ Chọn tệp CSV / JSON'}
                  <input
                    type="file"
                    accept=".csv,.json,text/csv,application/json"
                    onChange={(e) => void handleFileUpload(e)}
                    className="hidden"
                  />
                </span>
              </label>
            </div>

            <label className="block">
              <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                Nội dung bảng kê đối soát ({importMode})
              </span>
              <textarea
                rows={4}
                required
                value={rawContent}
                onChange={(e) => setRawContent(e.target.value)}
                placeholder={
                  importMode === 'CSV'
                    ? SAMPLE_CSV
                    : '[{"trackingCode":"VTP-2026-0001","actualCodVnd":2450000,"actualFeeVnd":32000}]'
                }
                className="mt-1 w-full rounded-2xl border border-[#B08A4A]/35 bg-[#FBF7EF] p-3 font-mono text-[11px]"
              />
            </label>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={autoConfirmMatched}
                  onChange={(e) => setAutoConfirmMatched(e.target.checked)}
                  className="h-4 w-4 accent-[#1C1410]"
                />
                <span className="text-[#1C1410]">
                  Tự động chốt thu tiền cho các vận đơn khớp 100%
                </span>
              </label>

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Ghi chú kế toán..."
                  className="w-56 rounded-full border border-[#B08A4A]/35 bg-[#FBF7EF] px-3.5 py-1.5 text-xs"
                />
                <button
                  type="submit"
                  disabled={importing}
                  data-testid="btn-import-cod-settlement"
                  className="rounded-full bg-[#1C1410] px-6 py-2 text-xs font-medium uppercase tracking-[0.14em] text-[#EBCF8F] disabled:opacity-50"
                >
                  {importing ? 'Đang đối soát...' : 'Import & Đối soát COD'}
                </button>
              </div>
            </div>
          </form>
        ) : (
          <p className="mt-4 rounded-2xl border border-[#B08A4A]/40 bg-[#FFF8EB] px-4 py-3 text-xs text-[#8A5A12]">
            Chế độ chỉ xem: chỉ vai trò có quyền{' '}
            <code>order.cod.reconcile</code> mới được phép nhập bảng kê đối soát
            COD.
          </p>
        )}
      </section>

      {/* Batches & Detail */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              Lịch sử Kỳ Đối soát COD ({batches.length})
            </p>
            <h4 className="font-editorial mt-0.5 text-2xl text-[#1C1410]">
              Chi tiết Kỳ đối soát &amp; Phân loại Sai lệch
            </h4>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadBatches()}
            className="rounded-full border border-[#B08A4A]/45 px-4 py-1.5 text-xs text-[#8A672C]"
          >
            {loading ? 'Đang tải...' : 'Làm mới'}
          </button>
        </div>

        {batches.length > 0 ? (
          <>
            <div className="mt-4 flex flex-wrap gap-2">
              {batchesPag.paginatedItems.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => void handleSelectBatch(b)}
                  className={`rounded-2xl border px-3.5 py-2 text-left text-xs transition-colors ${
                    selectedBatch?.id === b.id
                      ? 'border-[#1C1410] bg-[#1C1410] text-[#FBF7EF]'
                      : 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#1C1410] hover:border-[#8A672C]'
                  }`}
                >
                  <p className="font-mono font-bold">{b.batchCode}</p>
                  <p className="text-[10px] opacity-80">
                    {b.carrier} · {b.matchedCount}/{b.totalLines} khớp ·{' '}
                    {formatDateTime(b.createdAt)}
                  </p>
                </button>
              ))}
            </div>
            {batchesPag.totalPages > 1 ? (
              <PaginationBar
                compact
                page={batchesPag.page}
                pageSize={batchesPag.pageSize}
                totalItems={batchesPag.totalItems}
                onPageChange={batchesPag.setPage}
                onPageSizeChange={batchesPag.setPageSize}
                pageSizeOptions={batchesPag.pageSizeOptions}
                itemLabel="kỳ COD"
                className="mt-3 rounded-2xl"
              />
            ) : null}
          </>
        ) : null}

        {selectedBatch ? (
          <div className="mt-5 space-y-4">
            {/* Batch KPI Summary */}
            <div
              className={`grid gap-3 sm:grid-cols-2 ${showCostData ? 'lg:grid-cols-4' : 'lg:grid-cols-3'}`}
            >
              <div className="rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF] p-4">
                <p className="text-[10px] uppercase tracking-[0.12em] text-[#7A6A5B]">
                  Tiền thu hộ dự kiến
                </p>
                <p className="mt-1 font-mono text-xl font-bold text-[#1C1410]">
                  <AnimatedTelemetryNumber
                    value={selectedBatch.totalExpectedCodVnd}
                    format="vnd"
                  />
                </p>
              </div>
              <div className="rounded-2xl border border-[#2E6B47]/30 bg-[#F2FBF6] p-4">
                <p className="text-[10px] uppercase tracking-[0.12em] text-[#1E4B32]">
                  Tiền thực nhận
                </p>
                <p className="mt-1 font-mono text-xl font-bold text-[#1E4B32]">
                  <AnimatedTelemetryNumber
                    value={selectedBatch.totalActualCodVnd}
                    format="vnd"
                  />
                </p>
              </div>
              <div className="rounded-2xl border border-[#D9822B]/35 bg-[#FFF8EB] p-4">
                <p className="text-[10px] uppercase tracking-[0.12em] text-[#9A5B13]">
                  Khớp / Lệch / Không thấy
                </p>
                <p className="mt-1 font-mono text-xl font-bold text-[#1C1410]">
                  {selectedBatch.matchedCount} / {selectedBatch.mismatchCount} /{' '}
                  {selectedBatch.notFoundCount}
                </p>
              </div>
              {showCostData ? (
                <div className="rounded-2xl border border-[#1C1410]/25 bg-[#1C1410] p-4 text-[#FBF7EF]">
                  <p className="text-[10px] uppercase tracking-[0.12em] text-[#EBCF8F]">
                    Chênh lệch phí vận chuyển
                  </p>
                  <p className="mt-1 font-mono text-xl font-bold text-[#EBCF8F]">
                    {typeof selectedBatch.carrierFeeVarianceVnd === 'number'
                      ? FORMAT_VND(selectedBatch.carrierFeeVarianceVnd)
                      : '—'}
                  </p>
                </div>
              ) : null}
            </div>

            {/* Filter pills + Confirm button */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ['ALL', 'Tất cả'],
                    [CodSettlementMatchStatus.MATCHED, 'Khớp tiền'],
                    [
                      CodSettlementMatchStatus.AMOUNT_MISMATCH,
                      'Lệch tiền',
                    ],
                    [CodSettlementMatchStatus.NOT_FOUND, 'Không thấy vận đơn'],
                    [
                      CodSettlementMatchStatus.ALREADY_SETTLED,
                      'Đã chốt trước đó',
                    ],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setLineFilter(key)}
                    className={`rounded-full px-3 py-1 font-mono text-[10.5px] ${
                      lineFilter === key
                        ? 'bg-[#1C1410] text-[#EBCF8F]'
                        : 'border border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C4B41]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {canReconcile && selectedBatch.status === 'DRAFT' ? (
                <button
                  type="button"
                  disabled={importing}
                  onClick={() => void handleConfirmSettlement(selectedBatch)}
                  className="rounded-full bg-[#1E4B32] px-4 py-1.5 text-xs font-medium text-white hover:opacity-90"
                >
                  Xác nhận Chốt Đối soát
                </button>
              ) : null}
            </div>

            {/* Lines table */}
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#B08A4A]/25 bg-[#F4EBDA]/65 text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                  <tr>
                    <th className="whitespace-nowrap px-3 py-2.5">Mã vận đơn</th>
                    <th className="whitespace-nowrap px-3 py-2.5">Mã đơn</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right">COD Dự kiến</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right">COD Thực nhận</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right">Chênh lệch COD</th>
                    {showCostData ? (
                      <th className="whitespace-nowrap px-3 py-2.5 text-right">Lệch phí VC</th>
                    ) : null}
                    <th className="whitespace-nowrap px-3 py-2.5">Trạng thái đối soát</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#B08A4A]/15 font-mono text-[11px]">
                  {filteredLines.length === 0 ? (
                    <tr>
                      <td
                        colSpan={showCostData ? 7 : 6}
                        className="px-4 py-6 text-center font-sans text-[#7A6A5B]"
                      >
                        Không có dòng vận đơn nào trong bộ lọc này.
                      </td>
                    </tr>
                  ) : (
                    linesPag.paginatedItems.map((line) => {
                      const badge = COD_LINE_MATCH_STYLE[line.matchStatus];
                      return (
                        <tr key={line.id} className="hover:bg-[#FBF7EF]/70">
                          <td className="whitespace-nowrap px-3 py-2 font-semibold text-[#1C1410]">
                            {line.trackingCode}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-[#5C4B41]">
                            {line.orderCode || '—'}
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2 text-right">
                            {FORMAT_VND(line.expectedCodVnd)}
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2 text-right font-semibold text-[#1E4B32]">
                            {FORMAT_VND(line.actualCodVnd)}
                          </td>
                          <td
                            className={`adm-tabular whitespace-nowrap px-3 py-2 text-right font-semibold ${
                              line.codVarianceVnd !== 0
                                ? 'text-[#8B2E2E]'
                                : 'text-[#1E4B32]'
                            }`}
                          >
                            {FORMAT_VND(line.codVarianceVnd)}
                          </td>
                          {showCostData ? (
                            <td className="adm-tabular whitespace-nowrap px-3 py-2 text-right text-[#5C4B41]">
                              {typeof line.carrierFeeVarianceVnd === 'number'
                                ? FORMAT_VND(line.carrierFeeVarianceVnd)
                                : '—'}
                            </td>
                          ) : null}
                          <td className="whitespace-nowrap px-3 py-2">
                            <span
                              className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] ${badge.cls}`}
                            >
                              {badge.label}
                            </span>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={linesPag.page}
              pageSize={linesPag.pageSize}
              totalItems={linesPag.totalItems}
              onPageChange={linesPag.setPage}
              onPageSizeChange={linesPag.setPageSize}
              pageSizeOptions={linesPag.pageSizeOptions}
              itemLabel="dòng đối soát COD"
              className="rounded-2xl"
            />
          </div>
        ) : (
          <p className="mt-4 rounded-2xl border border-[#B08A4A]/20 bg-[#FBF7EF] p-6 text-center text-xs text-[#7A6A5B]">
            Chưa có lô đối soát COD nào được nhập.
          </p>
        )}
      </section>
    </div>
  );
}
