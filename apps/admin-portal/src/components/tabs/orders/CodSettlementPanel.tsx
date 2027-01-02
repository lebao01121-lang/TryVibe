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
  type CodSettlementBatchDTO,
  type Role,
} from '@atelier/contracts';
import { AnimatedTelemetryNumber } from '@atelier/motion-kit';
import { adminFetch, extractList, hasAdminPermission } from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { AdminModalShell } from '../../AdminModalShell';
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

const SAMPLE_CSV = `Mã vận đơn, Tiền COD thực thu, Phí giao hàng, Ghi chú
VTP-2026-0001, 2450000, 32000, Đối soát COD kỳ 1
GHN-2026-0002, 1890000, 28000, Đối soát COD kỳ 1`;

function normalizeCodCsvHeadersForApi(rawText: string): string {
  const lines = rawText.split(/\r?\n/);
  const firstIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstIdx < 0) return rawText;
  const cols = lines[firstIdx]!.split(',').map((c) => c.trim());
  const lower = cols.map((c) =>
    c
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd'),
  );
  const looksVietnameseHeader = lower.some(
    (c) =>
      c.includes('ma van don') ||
      c.includes('cod thuc') ||
      c.includes('phi giao'),
  );
  if (!looksVietnameseHeader) return rawText;
  const mapped = lower.map((c, idx) => {
    if (c.includes('ma van don')) return 'trackingCode';
    if (c.includes('ma don')) return 'orderCode';
    if (c.includes('cod') || c.includes('tien thu')) return 'actualCodVnd';
    if (c.includes('phi')) return 'actualFeeVnd';
    if (c.includes('ghi chu')) return 'note';
    return cols[idx] || '';
  });
  const nextLines = [...lines];
  nextLines[firstIdx] = mapped.join(',');
  return nextLines.join('\n');
}

export function CodSettlementPanel({
  roles,
  onRefreshOrders,
}: CodSettlementPanelProps) {
  const canReconcile = hasAdminPermission(roles, Permission.ORDER_COD_RECONCILE);
  const showCostData = canReadCostPrice(roles);

  const [batches, setBatches] = useState<CodSettlementBatchDTO[]>([]);
  const [selectedBatch, setSelectedBatch] =
    useState<CodSettlementBatchDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [showImportDrawer, setShowImportDrawer] = useState(false);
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
          'Tài khoản hiện tại không có quyền đối soát thu hộ COD (chỉ dành cho Quản trị cao nhất).',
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
        const rawLines = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.lines)
            ? parsed.lines
            : [];
        const lines = rawLines.map((entry: unknown) => {
          if (!entry || typeof entry !== 'object') return entry;
          const rec = entry as Record<string, unknown>;
          return {
            trackingCode:
              rec.trackingCode ?? rec['Mã vận đơn'] ?? rec.maVanDon ?? '',
            actualCodVnd:
              rec.actualCodVnd ??
              rec['Tiền COD thực thu'] ??
              rec.tienCodThucThu ??
              0,
            actualFeeVnd:
              rec.actualFeeVnd ?? rec['Phí giao hàng'] ?? rec.phiGiaoHang ?? 0,
            ...(rec.note ?? rec['Ghi chú']
              ? { note: rec.note ?? rec['Ghi chú'] }
              : {}),
          };
        });
        if (lines.length === 0) {
          setFeedback({
            kind: 'error',
            message:
              'Dữ liệu JSON chưa đúng cấu trúc danh sách mã vận đơn và số tiền thu hộ.',
          });
          setImporting(false);
          return;
        }
        payload = {
          carrier,
          statementRef: statementRef.trim() || undefined,
          fileName: fileName || 'bang-ke-cod.json',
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
        fileName: fileName || 'bang-ke-cod.csv',
        csvContent: normalizeCodCsvHeadersForApi(rawContent),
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
      setShowImportDrawer(false);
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
          'Nạp bảng kê đối soát COD thất bại. Vui lòng kiểm tra quyền truy cập và định dạng tệp.',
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
          note: 'Xác nhận chốt đối soát thu hộ COD về sổ quỹ',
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
        message: `Đã chốt đối soát kỳ ${res.data.batchCode} (${res.data.matchedCount} vận đơn đã chốt thu hộ về sổ quỹ).`,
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
    <div data-testid="cod-settlement-panel" className="space-y-4">
      {/* Batches & Detail (Table-First Above the Fold) */}
      <section className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="ledger-eyebrow text-[var(--adm-text-muted)]">
              Lịch sử Kỳ Đối soát COD ({batches.length})
            </p>
            <h4 className="font-editorial mt-0.5 text-2xl text-[var(--adm-text)]">
              Chi tiết Kỳ đối soát &amp; Phân loại Sai lệch
            </h4>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadBatches()}
              className="rounded-full border border-[var(--adm-border-strong)] px-4 py-1.5 text-xs text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
            {canReconcile ? (
              <button
                type="button"
                data-testid="btn-open-cod-import-drawer"
                onClick={() => setShowImportDrawer(true)}
                className="rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90"
              >
                + Nhập bảng đối soát COD
              </button>
            ) : null}
          </div>
        </div>

        {!canReconcile ? (
          <p className="mt-3 rounded-2xl border border-amber-500/35 bg-amber-500/15 px-4 py-2.5 text-xs text-amber-800 dark:text-amber-300">
            Chế độ chỉ xem: chỉ tài khoản Quản trị được phân quyền đối soát thu
            hộ mới được phép nạp bảng kê COD.
          </p>
        ) : null}

        {feedback ? (
          <div
            role="status"
            className={`mt-3 rounded-2xl border px-4 py-2.5 text-xs ${
              feedback.kind === 'success'
                ? 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]'
                : 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]'
            }`}
          >
            {feedback.message}
          </div>
        ) : null}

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
                      ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:border-[var(--adm-text)]'
                  }`}
                >
                  <p className="font-mono font-bold">{b.batchCode}</p>
                  <p className="text-[10px] opacity-80">
                    {SHIPPING_METHOD_LABELS[b.carrier as ShippingMethod] ??
                      b.carrier}{' '}
                    · {b.matchedCount}/{b.totalLines} khớp ·{' '}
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
              <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4">
                <p className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                  Tiền thu hộ dự kiến
                </p>
                <p className="mt-1 font-mono text-xl font-bold text-[var(--adm-text)]">
                  <AnimatedTelemetryNumber
                    value={selectedBatch.totalExpectedCodVnd}
                    format="vnd"
                  />
                </p>
              </div>
              <div className="rounded-2xl border border-[#15803D]/35 bg-[#ECFDF5] p-4">
                <p className="text-[10px] uppercase tracking-[0.12em] text-[#15803D]">
                  Tiền thực nhận
                </p>
                <p className="mt-1 font-mono text-xl font-bold text-[#15803D]">
                  <AnimatedTelemetryNumber
                    value={selectedBatch.totalActualCodVnd}
                    format="vnd"
                  />
                </p>
              </div>
              <div className="rounded-2xl border border-[#B45309]/35 bg-[#FFFBEB] p-4">
                <p className="text-[10px] uppercase tracking-[0.12em] text-[#B45309]">
                  Khớp / Lệch / Không thấy
                </p>
                <p className="mt-1 font-mono text-xl font-bold text-[var(--adm-text)]">
                  {selectedBatch.matchedCount} / {selectedBatch.mismatchCount} /{' '}
                  {selectedBatch.notFoundCount}
                </p>
              </div>
              {showCostData ? (
                <div className="rounded-xl border border-white/15 bg-[#111214] p-4 text-white">
                  <p className="text-[10px] uppercase tracking-[0.12em] text-zinc-400">
                    Chênh lệch phí vận chuyển
                  </p>
                  <p className="mt-1 font-mono text-xl font-bold tabular-nums text-white">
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
                        ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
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
                  className="rounded-full bg-[#15803D] px-4 py-1.5 text-xs font-medium text-white hover:opacity-90"
                >
                  Xác nhận Chốt Đối soát
                </button>
              ) : null}
            </div>

            {/* Lines table */}
            <div className="overflow-x-auto w-full">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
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
                <tbody className="divide-y divide-[var(--adm-border)] font-mono text-[11px]">
                  {filteredLines.length === 0 ? (
                    <tr>
                      <td
                        colSpan={showCostData ? 7 : 6}
                        className="px-4 py-6 text-center font-sans text-[var(--adm-text-muted)]"
                      >
                        Không có dòng vận đơn nào trong bộ lọc này.
                      </td>
                    </tr>
                  ) : (
                    linesPag.paginatedItems.map((line) => {
                      const badge = COD_LINE_MATCH_STYLE[line.matchStatus];
                      return (
                        <tr key={line.id} className="hover:bg-[var(--adm-surface-subtle)]">
                          <td className="whitespace-nowrap px-3 py-2 font-semibold text-[var(--adm-text)]">
                            {line.trackingCode}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-[var(--adm-text-muted)]">
                            {line.orderCode || '—'}
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2 text-right">
                            {FORMAT_VND(line.expectedCodVnd)}
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-2 text-right font-semibold text-[#15803D]">
                            {FORMAT_VND(line.actualCodVnd)}
                          </td>
                          <td
                            className={`adm-tabular whitespace-nowrap px-3 py-2 text-right font-semibold ${
                              line.codVarianceVnd !== 0
                                ? 'text-[#C81E1E]'
                                : 'text-[#15803D]'
                            }`}
                          >
                            {FORMAT_VND(line.codVarianceVnd)}
                          </td>
                          {showCostData ? (
                            <td className="adm-tabular whitespace-nowrap px-3 py-2 text-right text-[var(--adm-text-muted)]">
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
          <p className="mt-4 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-6 text-center text-xs text-[var(--adm-text-muted)]">
            Chưa có lô đối soát COD nào được nhập. Nhấn &ldquo;+ Nhập bảng đối soát COD&rdquo; ở góc trên để nạp bảng kê từ hãng vận chuyển.
          </p>
        )}
      </section>

      {/* SLIDE-OVER DRAWER: + Nhập bảng đối soát COD */}
      <AdminModalShell
        open={showImportDrawer}
        layout="drawer"
        ariaLabel="Nhập bảng kê đối soát tiền thu hộ COD"
        testId="cod-import-drawer"
        maxWidthClassName="max-w-2xl"
        eyebrow=""
        title="Nhập bảng đối soát tiền thu hộ COD"
        headerActions={
          <button
            type="button"
            onClick={() => {
              setImportMode('CSV');
              setRawContent(SAMPLE_CSV);
            }}
            className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-xs font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
          >
            Chèn mẫu CSV chuẩn
          </button>
        }
        onClose={() => setShowImportDrawer(false)}
        onSubmit={canReconcile ? handleImport : undefined}
        cancelLabel="Đóng"
        submitLabel={canReconcile ? 'Nạp bảng kê & Đối soát COD' : undefined}
        submittingLabel="Đang đối soát..."
        submitting={importing}
        submitTestId="btn-import-cod-settlement"
      >
        <div className="space-y-4 text-xs">
          <p className="text-[var(--adm-text-muted)]">
            Tải tệp hoặc dán bảng kê tiền thu hộ từ GHN, GHTK, AhaMove hoặc
            Viettel Post theo các cột:{' '}
            <strong className="text-[var(--adm-text)]">
              Mã vận đơn, Tiền COD thực thu, Phí giao hàng, Ghi chú
            </strong>
            .
          </p>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="font-semibold text-[var(--adm-text)]">
                Hãng vận chuyển *
              </span>
              <select
                value={carrier}
                onChange={(e) => setCarrier(e.target.value as ShippingMethod)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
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
              <span className="font-semibold text-[var(--adm-text)]">
                Mã kỳ đối soát *
              </span>
              <input
                type="text"
                value={statementRef}
                onChange={(e) => setStatementRef(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 font-mono text-xs"
              />
            </label>

            <label className="block">
              <span className="font-semibold text-[var(--adm-text)]">
                Định dạng bảng kê
              </span>
              <select
                value={importMode}
                onChange={(e) =>
                  setImportMode(e.target.value as 'CSV' | 'JSON')
                }
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-xs"
              >
                <option value="CSV">Bảng kê CSV từ hãng vận chuyển</option>
                <option value="JSON">Dữ liệu JSON</option>
              </select>
            </label>

            <div className="flex flex-col justify-end">
              <span className="mb-1 font-semibold text-[var(--adm-text)]">
                Tải tệp từ máy tính
              </span>
              <label className="cursor-pointer rounded-xl border border-dashed border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-center font-medium text-[var(--adm-text)] hover:opacity-85">
                {fileName ? `Đã chọn tệp: ${fileName}` : 'Chọn tệp CSV / JSON'}
                <input
                  type="file"
                  accept=".csv,.json,text/csv,application/json"
                  onChange={(e) => void handleFileUpload(e)}
                  className="hidden"
                />
              </label>
            </div>
          </div>

          <label className="block">
            <span className="font-semibold text-[var(--adm-text)]">
              Nội dung bảng kê đối soát (Mã vận đơn, Tiền COD thực thu, Phí giao hàng, Ghi chú) *
            </span>
            <textarea
              rows={5}
              required
              value={rawContent}
              onChange={(e) => setRawContent(e.target.value)}
              placeholder={
                importMode === 'CSV'
                  ? SAMPLE_CSV
                  : '[{"Mã vận đơn":"VTP-2026-0001","Tiền COD thực thu":2450000,"Phí giao hàng":32000}]'
              }
              className="mt-1 w-full rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-3 font-mono text-[11px]"
            />
          </label>

          <label className="block">
            <span className="font-semibold text-[var(--adm-text)]">
              Ghi chú kế toán (tùy chọn)
            </span>
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="VD: Đối soát tiền thu hộ tuần 4 tháng 12..."
              className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2 text-xs"
            />
          </label>

          <label className="flex items-center gap-2 pt-1">
            <input
              type="checkbox"
              checked={autoConfirmMatched}
              onChange={(e) => setAutoConfirmMatched(e.target.checked)}
              className="h-4 w-4 accent-[var(--adm-text)]"
            />
            <span className="text-[var(--adm-text)]">
              Tự động chốt thu tiền cho các vận đơn khớp 100%
            </span>
          </label>
        </div>
      </AdminModalShell>
    </div>
  );
}
