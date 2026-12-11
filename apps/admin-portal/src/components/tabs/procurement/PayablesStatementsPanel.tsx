'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  SupplierPayableStatus,
  type SupplierPaymentInstallmentDTO,
  type SupplierStatementDTO,
} from '@atelier/contracts';
import { adminFetch, extractList } from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  FORMAT_VND,
  PAYABLE_STATUS_STYLE,
  STATEMENT_STATUS_STYLE,
  formatDateTime,
  type ExtendedPayable,
  type ExtendedSupplier,
} from './procurement-utils';

export interface PayablesStatementsPanelProps {
  suppliers: readonly ExtendedSupplier[];
  payables: readonly ExtendedPayable[];
  showCostData: boolean;
  onRefresh: () => Promise<void>;
}

export function PayablesStatementsPanel({
  suppliers,
  payables,
  showCostData,
  onRefresh,
}: PayablesStatementsPanelProps) {
  const [statements, setStatements] = useState<SupplierStatementDTO[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Installment Payment Modal
  const [payingPayable, setPayingPayable] = useState<ExtendedPayable | null>(
    null,
  );
  const [installments, setInstallments] = useState<
    SupplierPaymentInstallmentDTO[]
  >([]);
  const [instAmount, setInstAmount] = useState(0);
  const [instBankRef, setInstBankRef] = useState('');
  const [instMethod, setInstMethod] = useState<
    'BANK_TRANSFER' | 'CASH' | 'OFFSET_DEBIT_NOTE'
  >('BANK_TRANSFER');
  const [instDate, setInstDate] = useState(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [instNote, setInstNote] = useState('');

  // Generate Monthly Statement form
  const [stmtSupplierId, setStmtSupplierId] = useState(suppliers[0]?.id ?? '');
  const [stmtMonth, setStmtMonth] = useState(() =>
    new Date().toISOString().slice(0, 7),
  );
  const [stmtNote, setStmtNote] = useState('');

  const supplierMap = useMemo(() => {
    const map = new Map<string, ExtendedSupplier>();
    for (const s of suppliers) map.set(s.id, s);
    return map;
  }, [suppliers]);

  const loadStatements = useCallback(async () => {
    const res = await adminFetch<unknown>(
      '/api/v1/admin/procurement/statements',
    );
    if (res.ok) {
      setStatements(
        extractList<SupplierStatementDTO>(res.data, ['items', 'statements']),
      );
    }
  }, []);

  useEffect(() => {
    void loadStatements();
  }, [loadStatements]);

  const openInstallmentModal = async (pay: ExtendedPayable) => {
    setPayingPayable(pay);
    const balance =
      pay.balanceDueVnd ??
      Math.max(
        0,
        pay.amountPayableVnd -
          (pay.debitOffsetVnd ?? 0) -
          (pay.paidAmountVnd ?? 0),
      );
    setInstAmount(balance || pay.amountPayableVnd);
    setInstBankRef('');
    setInstMethod('BANK_TRANSFER');
    setInstDate(new Date().toISOString().slice(0, 10));
    setInstNote('');
    const res = await adminFetch<unknown>(
      `/api/v1/admin/procurement/payables/${encodeURIComponent(pay.id)}/installments`,
    );
    if (res.ok) {
      setInstallments(
        extractList<SupplierPaymentInstallmentDTO>(res.data, [
          'items',
          'installments',
        ]),
      );
    } else {
      setInstallments(pay.installments ?? []);
    }
  };

  const handleRecordInstallment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!payingPayable) return;
    if (!instBankRef.trim()) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng nhập mã tham chiếu chuyển khoản (bankReference).',
      });
      return;
    }

    setBusyKey(`inst-${payingPayable.id}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/procurement/payables/${encodeURIComponent(payingPayable.id)}/installments`,
      {
        method: 'POST',
        body: JSON.stringify({
          amountVnd: Math.max(1, Number(instAmount) || 0),
          bankReference: instBankRef.trim(),
          paymentMethod: instMethod,
          paidAt: `${instDate}T12:00:00.000Z`,
          note: instNote.trim() || undefined,
        }),
      },
    );

    if (res.ok) {
      const msg = `Đã ghi nhận đợt thanh toán ${FORMAT_VND(instAmount)} (UNC: ${instBankRef.trim()}).`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'THANH TOÁN TRẢ GÓP AP', message: msg });
      setPayingPayable(null);
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Ghi nhận thanh toán đợt thất bại.',
      });
    }
    setBusyKey(null);
  };

  const handleGenerateStatement = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const supId = stmtSupplierId || suppliers[0]?.id || '';
    if (!supId) return;

    setBusyKey('gen-stmt');
    setFeedback(null);
    const res = await adminFetch<SupplierStatementDTO>(
      '/api/v1/admin/procurement/statements/generate',
      {
        method: 'POST',
        body: JSON.stringify({
          supplierId: supId,
          periodMonth: stmtMonth,
          note: stmtNote.trim() || undefined,
        }),
      },
    );

    if (res.ok && res.data) {
      const msg = `Đã lập & phát hành Biên bản đối soát tháng ${res.data.statementNumber} (${stmtMonth}) sang Partner Portal.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'BIÊN BẢN ĐỐI SOÁT THÁNG', message: msg });
      setStmtNote('');
      await loadStatements();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Lập biên bản đối soát tháng thất bại.',
      });
    }
    setBusyKey(null);
  };

  const totalBalanceDue = useMemo(
    () =>
      payables
        .filter((p) => p.status !== SupplierPayableStatus.PAID)
        .reduce(
          (sum, p) =>
            sum +
            (p.balanceDueVnd ??
              Math.max(
                0,
                p.amountPayableVnd -
                  (p.debitOffsetVnd ?? 0) -
                  (p.paidAmountVnd ?? 0),
              )),
          0,
        ),
    [payables],
  );

  const payablesPag = usePagination(payables, {
    defaultPageSize: 15,
  });
  const statementsPag = usePagination(statements, {
    defaultPageSize: 10,
  });
  const installmentsPag = usePagination(installments, {
    defaultPageSize: 10,
    resetDeps: [payingPayable?.id],
  });

  return (
    <div data-testid="procurement-subtab-payables" className="space-y-6">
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

      {/* Payables & Multi-Installment Table */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              AP Ledger · Debit Note Offset · Multi-Installment Settlement
            </p>
            <h3 className="font-editorial mt-1 text-3xl text-[#1C1410]">
              Công nợ Nhà cung cấp &amp; Trả góp ({payables.length})
            </h3>
          </div>
          {showCostData ? (
            <div className="rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] px-4 py-2.5 text-right">
              <p className="text-[10px] uppercase tracking-[0.14em] text-[#7A6A5B]">
                Tổng số dư còn phải trả (Balance Due)
              </p>
              <p className="font-editorial text-2xl text-[#1C1410]">
                {FORMAT_VND(totalBalanceDue)}
              </p>
            </div>
          ) : null}
        </div>

        <div className="mt-4 overflow-hidden rounded-2xl border border-[#B08A4A]/20">
          <div className="w-full overflow-x-auto">
            <table className="w-full min-w-[820px] text-left text-xs">
            <thead className="border-b border-[#B08A4A]/25 bg-[#F4EBDA]/65 text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
              <tr>
                <th className="px-3.5 py-3">Nhà cung cấp</th>
                <th className="px-3.5 py-3">GRN / PO</th>
                <th className="px-3.5 py-3 text-right">Tổng công nợ</th>
                {showCostData ? (
                  <>
                    <th className="px-3.5 py-3 text-right">Bù trừ Debit Note</th>
                    <th className="px-3.5 py-3 text-right">Đã trả</th>
                    <th className="px-3.5 py-3 text-right">Còn phải trả</th>
                  </>
                ) : null}
                <th className="px-3.5 py-3">Hạn TT / Trạng thái</th>
                <th className="px-3.5 py-3 text-right">Thanh toán</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#B08A4A]/15">
              {payablesPag.paginatedItems.length === 0 ? (
                <tr>
                  <td
                    colSpan={showCostData ? 8 : 5}
                    className="px-4 py-8 text-center text-[#7A6A5B]"
                  >
                    Chưa có phiếu công nợ nào phát sinh.
                  </td>
                </tr>
              ) : (
                payablesPag.paginatedItems.map((pay) => {
                  const sup = supplierMap.get(pay.supplierId);
                  const supplierLabel = sup ? `${sup.code} · ${sup.name}` : pay.supplierId;
                  const isPaid = pay.status === SupplierPayableStatus.PAID;
                  const debitOffset = pay.debitOffsetVnd ?? 0;
                  const paidAmt = pay.paidAmountVnd ?? (isPaid ? pay.amountPayableVnd : 0);
                  const balanceDue =
                    pay.balanceDueVnd ??
                    Math.max(0, pay.amountPayableVnd - debitOffset - paidAmt);

                  return (
                    <tr key={pay.id} className="hover:bg-[#FBF7EF]/60">
                      <td className="px-3.5 py-3 font-medium text-[#1C1410]">
                        <p title={supplierLabel} className="max-w-[220px] truncate">
                          {supplierLabel}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-3 font-mono text-[11px] tabular-nums text-[#5C4B41]">
                        {pay.grnNumber || `GRN ${pay.grnId.slice(0, 10)}…`}
                        {pay.poNumber ? (
                          <span className="block text-[10px] text-[#7A6A5B]">
                            PO: {pay.poNumber}
                          </span>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono font-semibold tabular-nums text-[#1C1410]">
                        {FORMAT_VND(pay.amountPayableVnd)}
                      </td>
                      {showCostData ? (
                        <>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono tabular-nums text-[#8B2E2E]">
                            {debitOffset > 0
                              ? `-${FORMAT_VND(debitOffset)}`
                              : '0₫'}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono tabular-nums text-[#1E4B32]">
                            {FORMAT_VND(paidAmt)}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono font-bold tabular-nums text-[#1C1410]">
                            {FORMAT_VND(balanceDue)}
                          </td>
                        </>
                      ) : null}
                      <td className="whitespace-nowrap px-3.5 py-3">
                        <span
                          className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] ${PAYABLE_STATUS_STYLE[pay.status] || 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C4B41]'}`}
                        >
                          {pay.status}
                        </span>
                        <p className="mt-0.5 font-mono text-[10px] tabular-nums text-[#7A6A5B]">
                          Hạn: {pay.dueDate}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-3 text-right">
                        {!isPaid ? (
                          <button
                            type="button"
                            data-testid={`btn-mark-paid-${pay.id}`}
                            onClick={() => void openInstallmentModal(pay)}
                            className="shrink-0 whitespace-nowrap rounded-full bg-[#1E4B32] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-white hover:opacity-90"
                          >
                            Ghi nhận Trả góp
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void openInstallmentModal(pay)}
                            className="shrink-0 whitespace-nowrap font-mono text-[10px] text-[#2E6B47] underline"
                          >
                            ✓ Xem lịch sử đợt
                          </button>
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
            page={payablesPag.page}
            pageSize={payablesPag.pageSize}
            totalItems={payablesPag.totalItems}
            onPageChange={payablesPag.setPage}
            onPageSizeChange={payablesPag.setPageSize}
            pageSizeOptions={payablesPag.pageSizeOptions}
            itemLabel="khoản công nợ"
          />
        </div>
      </section>

      {/* Monthly Reconciliation Statements */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6 text-xs">
        <p className="ledger-eyebrow text-[#8A672C]">
          Monthly Supplier Statements · ISSUED → SUPPLIER_CONFIRMED / DISPUTED
        </p>
        <h4 className="font-editorial mt-0.5 text-2xl text-[#1C1410]">
          Biên bản Đối soát Công nợ Tháng ({statements.length})
        </h4>

        <form
          onSubmit={handleGenerateStatement}
          className="mt-4 grid gap-3 rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-4 sm:grid-cols-4"
        >
          <select
            value={stmtSupplierId || suppliers[0]?.id || ''}
            onChange={(e) => setStmtSupplierId(e.target.value)}
            className="rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2"
          >
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.code} · {s.name}
              </option>
            ))}
          </select>
          <input
            type="month"
            required
            value={stmtMonth}
            onChange={(e) => setStmtMonth(e.target.value)}
            className="rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
          />
          <input
            type="text"
            value={stmtNote}
            onChange={(e) => setStmtNote(e.target.value)}
            placeholder="Ghi chú kỳ đối soát..."
            className="rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2"
          />
          <button
            type="submit"
            disabled={busyKey === 'gen-stmt'}
            className="rounded-full bg-[#1C1410] px-4 py-2 font-medium uppercase tracking-[0.14em] text-[#EBCF8F]"
          >
            {busyKey === 'gen-stmt'
              ? 'Đang tạo biên bản...'
              : '+ Tạo Biên bản Tháng'}
          </button>
        </form>

        <div className="mt-4 space-y-2.5">
          {statements.length === 0 ? (
            <p className="rounded-2xl bg-[#FBF7EF] p-6 text-center text-[#7A6A5B]">
              Chưa có biên bản đối soát tháng nào được tạo.
            </p>
          ) : (
            statementsPag.paginatedItems.map((st) => (
              <article
                key={st.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/75 p-4"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="whitespace-nowrap font-mono text-sm tabular-nums text-[#1C1410]">
                      {st.statementNumber}
                    </strong>
                    <span className="whitespace-nowrap rounded-full bg-white px-2.5 py-0.5 font-mono text-[10px] tabular-nums">
                      Kỳ {st.periodMonth}
                    </span>
                    <span
                      className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] ${STATEMENT_STATUS_STYLE[st.status]}`}
                    >
                      {st.status}
                    </span>
                  </div>
                  <p className="font-mono text-[11px] tabular-nums text-[#5C4B41]">
                    NCC: {st.supplierName || st.supplierId.slice(0, 12)} · Phát
                    sinh HĐ: {FORMAT_VND(st.invoicedTotalVnd)} · Debit Note: -
                    {FORMAT_VND(st.debitNotesTotalVnd)} · Đã trả:{' '}
                    {FORMAT_VND(st.paidTotalVnd)} · Dư cuối kỳ:{' '}
                    <strong className="text-[#1C1410]">
                      {FORMAT_VND(st.closingBalanceVnd)}
                    </strong>
                  </p>
                  {st.disputeReason ? (
                    <p className="text-[11px] font-medium text-[#8B2E2E]">
                      ⚠ Lý do khiếu nại từ NCC: &ldquo;{st.disputeReason}&rdquo;
                    </p>
                  ) : null}
                </div>
                <span className="shrink-0 whitespace-nowrap font-mono text-[10.5px] tabular-nums text-[#7A6A5B]">
                  {formatDateTime(st.createdAt)}
                </span>
              </article>
            ))
          )}
        </div>
        <PaginationBar
          page={statementsPag.page}
          pageSize={statementsPag.pageSize}
          totalItems={statementsPag.totalItems}
          onPageChange={statementsPag.setPage}
          onPageSizeChange={statementsPag.setPageSize}
          pageSizeOptions={statementsPag.pageSizeOptions}
          itemLabel="biên bản"
          compact
          className="mt-3 rounded-2xl border border-[#B08A4A]/20"
        />
      </section>

      {/* INSTALLMENT PAYMENT MODAL */}
      {payingPayable ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Thanh toán công nợ nhiều đợt"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/70 p-4 backdrop-blur-sm"
        >
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-3xl border border-[#2E6B47]/40 bg-[#FBF7EF] p-6 shadow-2xl text-xs">
            <div className="flex items-start justify-between gap-2 border-b border-[#B08A4A]/20 pb-3">
              <div>
                <p className="ledger-eyebrow text-[#1E4B32]">
                  AP Multi-Installment Payment
                </p>
                <h3 className="font-editorial text-3xl text-[#1C1410]">
                  Thanh toán Công nợ NCC
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setPayingPayable(null)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-[#5C4B41]"
              >
                Đóng
              </button>
            </div>

            {installments.length > 0 ? (
              <div className="mt-4 space-y-1.5">
                <p className="font-mono text-[10px] uppercase text-[#8A672C]">
                  Lịch sử các đợt đã thanh toán ({installments.length})
                </p>
                {installmentsPag.paginatedItems.map((inst) => (
                  <div
                    key={inst.id}
                    className="flex items-center justify-between gap-2 rounded-xl border border-[#B08A4A]/20 bg-white px-3 py-2 font-mono text-[11px] tabular-nums"
                  >
                    <span className="truncate">
                      Đợt #{inst.installmentNo} · {inst.bankReference}
                    </span>
                    <strong className="shrink-0 whitespace-nowrap text-[#1E4B32]">
                      {FORMAT_VND(inst.amountVnd)}
                    </strong>
                  </div>
                ))}
                <PaginationBar
                  page={installmentsPag.page}
                  pageSize={installmentsPag.pageSize}
                  totalItems={installmentsPag.totalItems}
                  onPageChange={installmentsPag.setPage}
                  onPageSizeChange={installmentsPag.setPageSize}
                  pageSizeOptions={installmentsPag.pageSizeOptions}
                  itemLabel="đợt thanh toán"
                  compact
                  className="mt-2 rounded-xl border border-[#B08A4A]/20"
                />
              </div>
            ) : null}

            {payingPayable.status !== SupplierPayableStatus.PAID ? (
              <form onSubmit={handleRecordInstallment} className="mt-4 space-y-3">
                <label className="block">
                  <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                    Số tiền đợt này (VND) *
                  </span>
                  <input
                    type="number"
                    min={1}
                    required
                    value={instAmount}
                    onChange={(e) => setInstAmount(Number(e.target.value))}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
                  />
                </label>

                <label className="block">
                  <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                    Mã tham chiếu UNC ngân hàng (bankReference) *
                  </span>
                  <input
                    type="text"
                    required
                    value={instBankRef}
                    onChange={(e) => setInstBankRef(e.target.value)}
                    placeholder="VD: VCB-FT261201-88910"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
                  />
                </label>

                <div className="grid grid-cols-2 gap-3">
                  <label className="block">
                    <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                      Hình thức
                    </span>
                    <select
                      value={instMethod}
                      onChange={(e) =>
                        setInstMethod(
                          e.target.value as
                            | 'BANK_TRANSFER'
                            | 'CASH'
                            | 'OFFSET_DEBIT_NOTE',
                        )
                      }
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
                    >
                      <option value="BANK_TRANSFER">BANK_TRANSFER</option>
                      <option value="CASH">CASH</option>
                      <option value="OFFSET_DEBIT_NOTE">
                        OFFSET_DEBIT_NOTE
                      </option>
                    </select>
                  </label>
                  <label className="block">
                    <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                      Ngày chuyển
                    </span>
                    <input
                      type="date"
                      required
                      value={instDate}
                      onChange={(e) => setInstDate(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
                    />
                  </label>
                </div>

                <input
                  type="text"
                  value={instNote}
                  onChange={(e) => setInstNote(e.target.value)}
                  placeholder="Ghi chú kế toán..."
                  className="w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2"
                />

                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setPayingPayable(null)}
                    className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-[#5C4B41]"
                  >
                    Hủy
                  </button>
                  <button
                    type="submit"
                    disabled={busyKey === `inst-${payingPayable.id}`}
                    className="rounded-full bg-[#1E4B32] px-6 py-2 font-medium uppercase tracking-[0.14em] text-white"
                  >
                    {busyKey === `inst-${payingPayable.id}`
                      ? 'Đang ghi sổ...'
                      : 'Xác nhận Thanh toán'}
                  </button>
                </div>
              </form>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
