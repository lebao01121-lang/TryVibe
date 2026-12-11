'use client';

import { useCallback, useEffect, useMemo, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  parseSupplierEinvoiceXml,
  SupplierInvoiceDocType,
  SupplierPayableStatus,
  SupplierPaymentType,
  SupplierTaxType,
  validateVietnamTaxCode,
  type PayableVietQrDTO,
  type SupplierInvoiceDTO,
  type SupplierPaymentInstallmentDTO,
  type SupplierStatementDTO,
  type ThreeWayMatchResult,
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
  MATCH_STATUS_STYLE,
  PAYABLE_STATUS_STYLE,
  STATEMENT_STATUS_STYLE,
  SUPPLIER_TAX_TYPE_BADGES,
  formatDateTime,
  type ExtendedPayable,
  type ExtendedPurchaseOrder,
  type ExtendedSupplier,
} from './procurement-utils';

export interface InboundApVietQrPanelProps {
  suppliers: readonly ExtendedSupplier[];
  purchaseOrders: readonly ExtendedPurchaseOrder[];
  payables: readonly ExtendedPayable[];
  showCostData: boolean;
  onRefresh: () => Promise<void>;
}

export function InboundApVietQrPanel({
  suppliers,
  purchaseOrders,
  payables,
  showCostData,
  onRefresh,
}: InboundApVietQrPanelProps) {
  const [invoices, setInvoices] = useState<SupplierInvoiceDTO[]>([]);
  const [statements, setStatements] = useState<SupplierStatementDTO[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(
    null,
  );

  // VAT Enterprise Invoice Upload Form (+ TT 78 XML auto-parser)
  const [showVatForm, setShowVatForm] = useState(false);
  const [vatPoId, setVatPoId] = useState('');
  const [vatInvoiceNo, setVatInvoiceNo] = useState('');
  const [vatSymbol, setVatSymbol] = useState('1C26TAA');
  const [vatDate, setVatDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [vatTaxCode, setVatTaxCode] = useState('');
  const [vatSubtotal, setVatSubtotal] = useState(0);
  const [vatRatePct, setVatRatePct] = useState(8);
  const [vatPdfUrl, setVatPdfUrl] = useState('');
  const [vatXmlUrl, setVatXmlUrl] = useState('');
  const [vatXmlContent, setVatXmlContent] = useState('');
  const [vatXmlCheck, setVatXmlCheck] = useState<{
    valid: boolean;
    summary: string;
    errors: string[];
  } | null>(null);

  // Dynamic VietQR + Payment Advice Modal
  const [vietQrModal, setVietQrModal] = useState<{
    payable: ExtendedPayable;
    qr: PayableVietQrDTO | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const [installments, setInstallments] = useState<SupplierPaymentInstallmentDTO[]>([]);
  const [payAmount, setPayAmount] = useState(0);
  const [payType, setPayType] = useState<SupplierPaymentType>(SupplierPaymentType.FINAL_SETTLEMENT);
  const [payBankRef, setPayBankRef] = useState('');
  const [payAdviceUrl, setPayAdviceUrl] = useState('');
  const [payNote, setPayNote] = useState('');

  // Monthly statement form
  const [stmtSupplierId, setStmtSupplierId] = useState(suppliers[0]?.id ?? '');
  const [stmtMonth, setStmtMonth] = useState(() => new Date().toISOString().slice(0, 7));

  const supplierMap = useMemo(() => {
    const map = new Map<string, ExtendedSupplier>();
    for (const s of suppliers) map.set(s.id, s);
    return map;
  }, [suppliers]);

  const loadFinanceDocs = useCallback(async () => {
    const [invRes, stmtRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/procurement/invoices'),
      adminFetch<unknown>('/api/v1/admin/procurement/statements'),
    ]);
    if (invRes.ok) {
      setInvoices(extractList<SupplierInvoiceDTO>(invRes.data, ['items', 'invoices']));
    }
    if (stmtRes.ok) {
      setStatements(extractList<SupplierStatementDTO>(stmtRes.data, ['items', 'statements']));
    }
  }, []);

  useEffect(() => {
    void loadFinanceDocs();
  }, [loadFinanceDocs]);

  const handleXmlFilePicked = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      setVatXmlContent(text);
      setVatXmlUrl(file.name);
      const parsed = parseSupplierEinvoiceXml(text);
      if (parsed.invoiceNumber) setVatInvoiceNo(parsed.invoiceNumber);
      if (parsed.invoiceSymbol) setVatSymbol(parsed.invoiceSymbol);
      if (parsed.invoiceDate) setVatDate(parsed.invoiceDate.slice(0, 10));
      if (parsed.sellerTaxCode) setVatTaxCode(parsed.sellerTaxCode);
      if (parsed.subtotalVnd !== null) {
        setVatSubtotal(Math.max(0, Math.round(parsed.subtotalVnd)));
      }
      if (parsed.vatRatePct !== null && [0, 5, 8, 10].includes(parsed.vatRatePct)) {
        setVatRatePct(parsed.vatRatePct);
      }
      setVatXmlCheck({
        valid: parsed.valid,
        summary: parsed.valid
          ? `Đã đọc XML TT 78 hợp lệ · MST ${parsed.sellerTaxCode || '—'} · Số ${parsed.invoiceSymbol || ''}-${parsed.invoiceNumber || ''} · Tiền hàng ${FORMAT_VND(parsed.subtotalVnd ?? 0)} + VAT ${FORMAT_VND(parsed.vatAmountVnd ?? 0)}`
          : `XML TT 78 không hợp lệ (${parsed.errors.length} lỗi)`,
        errors: parsed.errors,
      });
    } catch (error: unknown) {
      setVatXmlCheck({
        valid: false,
        summary: 'Không thể đọc tệp XML đã chọn.',
        errors: [error instanceof Error ? error.message : String(error)],
      });
    }
  };

  const handleSubmitVatInvoice = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!vatPoId || (!vatInvoiceNo.trim() && !vatXmlContent.trim())) return;
    if (vatTaxCode.trim()) {
      const mstCheck = validateVietnamTaxCode(vatTaxCode);
      if (!mstCheck.valid) {
        setFeedback({
          kind: 'error',
          message: mstCheck.error || 'Mã số thuế người bán (MST) không hợp lệ theo chuẩn Việt Nam.',
        });
        return;
      }
    }
    setBusyKey('submit-vat');
    setFeedback(null);
    const vatAmt = Math.round((vatSubtotal * vatRatePct) / 100);
    const res = await adminFetch<{ invoice: SupplierInvoiceDTO; matchResult: ThreeWayMatchResult }>(
      '/api/v1/admin/procurement/invoices',
      {
        method: 'POST',
        body: JSON.stringify({
          poId: vatPoId,
          docType: SupplierInvoiceDocType.VAT_INVOICE,
          invoiceNumber: vatInvoiceNo.trim() || undefined,
          invoiceSymbol: vatSymbol.trim() || null,
          invoiceDate: vatDate || undefined,
          taxCode: vatTaxCode.trim() || null,
          subtotalVnd: Math.max(0, Number(vatSubtotal) || 0),
          vatRatePct: Math.max(0, Number(vatRatePct) || 0),
          vatAmountVnd: vatAmt,
          totalAmountVnd: Math.max(0, Number(vatSubtotal) || 0) + vatAmt,
          pdfFileUrl: vatPdfUrl.trim() || null,
          xmlFileUrl: vatXmlUrl.trim() || null,
          xmlContent: vatXmlContent.trim() || null,
        }),
      },
    );
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Tải hóa đơn VAT & đối soát 3 chiều thất bại.' });
      return;
    }
    const statusLabel = res.data?.matchResult.matchStatus || 'MATCHED';
    const msg = `Đã ghi nhận HĐ VAT ${res.data?.invoice.invoiceNumber || vatInvoiceNo} → Kết quả đối soát 3 chiều: ${statusLabel}.`;
    setFeedback({ kind: statusLabel === 'VARIANCE_HOLD' ? 'error' : 'success', message: msg });
    emitPortalToast({ kind: statusLabel === 'VARIANCE_HOLD' ? 'info' : 'success', message: msg });
    setShowVatForm(false);
    setVatXmlContent('');
    setVatXmlCheck(null);
    await Promise.all([loadFinanceDocs(), onRefresh()]);
  };

  const handleGenerateHouseholdStatement = async (payable: ExtendedPayable) => {
    if (!payable.poId) return;
    setBusyKey(`stmt-hh-${payable.id}`);
    setFeedback(null);
    const res = await adminFetch<{ invoice: SupplierInvoiceDTO; matchResult: ThreeWayMatchResult }>(
      '/api/v1/admin/procurement/invoices/internal-statement',
      {
        method: 'POST',
        body: JSON.stringify({
          poId: payable.poId,
          grnId: payable.grnId,
          autoApprove: true,
        }),
      },
    );
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Không thể sinh Bảng kê đối soát Hộ KD.' });
      return;
    }
    const msg = `Đã sinh Bảng kê ${res.data?.invoice.invoiceNumber} (0% VAT) & duyệt AP_APPROVED — sẵn sàng gửi Zalo và quét VietQR!`;
    setFeedback({ kind: 'success', message: msg });
    emitPortalToast({ kind: 'success', message: msg });
    await Promise.all([loadFinanceDocs(), onRefresh()]);
  };

  const handleDownloadStatementPdf = async (inv: SupplierInvoiceDTO) => {
    setBusyKey(`pdf-${inv.id}`);
    const res = await adminFetchBlob(
      `/api/v1/admin/procurement/invoices/${encodeURIComponent(inv.id)}/statement-pdf`,
    );
    setBusyKey(null);
    if (!res.ok || !res.data) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Không thể tải PDF Bảng kê đối soát.' });
      return;
    }
    triggerBlobDownload(res.data, `${inv.invoiceNumber}-bang-ke.pdf`);
  };

  const handleMatchInvoice = async (invoiceId: string, overrideApprove = false) => {
    setBusyKey(`match-${invoiceId}`);
    const res = await adminFetch(
      `/api/v1/admin/procurement/invoices/${encodeURIComponent(invoiceId)}/match`,
      {
        method: 'POST',
        body: JSON.stringify(
          overrideApprove
            ? { overrideApprove: true, overrideReason: 'Kế toán trưởng xác nhận duyệt ngoại lệ' }
            : {},
        ),
      },
    );
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Đối soát 3 chiều thất bại.' });
      return;
    }
    await Promise.all([loadFinanceDocs(), onRefresh()]);
  };

  const openVietQrPayoutModal = async (payable: ExtendedPayable) => {
    const balance =
      payable.balanceDueVnd ??
      Math.max(
        0,
        payable.amountPayableVnd -
          (payable.depositDeductedVnd ?? 0) -
          (payable.debitOffsetVnd ?? 0) -
          (payable.paidAmountVnd ?? 0),
      );
    setPayAmount(balance);
    setPayType(SupplierPaymentType.FINAL_SETTLEMENT);
    setPayBankRef(`VCB-${Date.now().toString().slice(-6)}`);
    setPayAdviceUrl('');
    setPayNote(`Thanh toán ${payable.poNumber || payable.id}`);
    setVietQrModal({ payable, qr: null, loading: true, error: null });

    const [qrRes, instRes] = await Promise.all([
      adminFetch<PayableVietQrDTO>(
        `/api/v1/admin/procurement/payables/${encodeURIComponent(payable.id)}/vietqr`,
      ),
      adminFetch<unknown>(
        `/api/v1/admin/procurement/payables/${encodeURIComponent(payable.id)}/installments`,
      ),
    ]);

    if (instRes.ok) {
      setInstallments(extractList<SupplierPaymentInstallmentDTO>(instRes.data, ['items', 'installments']));
    } else {
      setInstallments([]);
    }

    if (qrRes.ok && qrRes.data) {
      setPayAmount(qrRes.data.amountVnd || balance);
      setVietQrModal({ payable, qr: qrRes.data, loading: false, error: null });
    } else {
      setVietQrModal({
        payable,
        qr: null,
        loading: false,
        error: qrRes.error?.message || 'Không thể tạo mã VietQR (kiểm tra STK ngân hàng xưởng ở Tab 4).',
      });
    }
  };

  const handlePaySubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!vietQrModal?.payable) return;
    setBusyKey('pay-submit');
    const res = await adminFetch(
      `/api/v1/admin/procurement/payables/${encodeURIComponent(vietQrModal.payable.id)}/pay`,
      {
        method: 'POST',
        body: JSON.stringify({
          amountVnd: Math.max(1, Number(payAmount) || 0),
          paymentType: payType,
          bankReference: payBankRef.trim(),
          paymentMethod: 'BANK_TRANSFER',
          paymentAdviceUrl: payAdviceUrl.trim() || null,
          note: payNote.trim() || undefined,
        }),
      },
    );
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Ghi nhận thanh toán thất bại.' });
      return;
    }
    const msg = `Đã ghi nhận thanh toán & ảnh UNC (${payBankRef}) — tự động cập nhật bảng điểm SLA xưởng!`;
    setFeedback({ kind: 'success', message: msg });
    emitPortalToast({ kind: 'success', message: msg });
    setVietQrModal(null);
    await onRefresh();
  };

  const handleGenerateMonthlyStatement = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const supId = stmtSupplierId || suppliers[0]?.id || '';
    if (!supId) return;
    setBusyKey('gen-stmt');
    const res = await adminFetch('/api/v1/admin/procurement/statements/generate', {
      method: 'POST',
      body: JSON.stringify({ supplierId: supId, periodMonth: stmtMonth }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({ kind: 'error', message: res.error?.message || 'Không thể chốt sổ công nợ tháng.' });
      return;
    }
    emitPortalToast({ kind: 'success', message: `Đã tạo sổ công nợ kỳ ${stmtMonth}.` });
    await loadFinanceDocs();
  };

  const payablesPag = usePagination(payables, {
    defaultPageSize: 15,
  });
  const invoicesPag = usePagination(invoices, {
    defaultPageSize: 10,
  });
  const statementsPag = usePagination(statements, {
    defaultPageSize: 10,
  });
  const installmentsPag = usePagination(installments, {
    defaultPageSize: 10,
    resetDeps: [vietQrModal?.payable.id],
  });

  return (
    <div data-testid="inbound-ap-vietqr-panel" className="space-y-6">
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

      {/* SECTION 1: PAYABLES WITH 2 LEGAL MODES & VIETQR */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              Đối Soát 2 Chế Độ Pháp Lý (DN VAT vs Xưởng Hộ KD) &amp; Chi Trả VietQR Động
            </p>
            <h3 className="font-editorial mt-1 text-2xl text-[#1C1410]">
              Công Nợ Xưởng / NCC ({payables.length})
            </h3>
          </div>
          <button
            type="button"
            onClick={() => setShowVatForm((v) => !v)}
            className="rounded-full border border-[#2E5A8B]/45 bg-[#F2F7FC] px-4 py-2 text-xs font-semibold text-[#1E4066]"
          >
            {showVatForm ? 'Đóng form Hóa đơn VAT' : '+ Nhập Hóa Đơn VAT Đầu Vào (DN VAT)'}
          </button>
        </div>

        {/* Upload VAT Invoice form for VAT_ENTERPRISE */}
        {showVatForm ? (
          <form
            onSubmit={(e) => void handleSubmitVatInvoice(e)}
            className="mt-4 grid gap-3 rounded-2xl border border-[#2E5A8B]/30 bg-[#F2F7FC]/70 p-4 text-xs md:grid-cols-4"
          >
            <div className="md:col-span-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-[#2E5A8B]/45 bg-white/85 px-3 py-2.5">
              <div>
                <p className="font-semibold text-[#1E4066]">
                  Tải tệp XML Hóa đơn Điện tử Đầu vào (Chuẩn TT 78/2021/TT-BTC)
                </p>
                <p className="text-[11px] text-[#5C4B41]">
                  Hệ thống tự động bóc tách MST người bán, Số/Ký hiệu HĐ, Tiền hàng &amp; VAT và đối soát 3 chiều (PO ↔ GRN ↔ HĐ).
                </p>
              </div>
              <label className="cursor-pointer rounded-full border border-[#2E5A8B]/45 bg-[#F2F7FC] px-3.5 py-1.5 font-semibold text-[#1E4066] hover:bg-[#E4F0FB]">
                Chọn tệp .XML TT 78
                <input
                  type="file"
                  accept=".xml,text/xml,application/xml"
                  data-testid="procurement-vat-xml-file-input"
                  onChange={(e) => void handleXmlFilePicked(e)}
                  className="hidden"
                />
              </label>
              {vatXmlCheck ? (
                <div
                  data-testid="procurement-vat-xml-status"
                  className={`w-full rounded-lg border px-2.5 py-1.5 text-[11px] ${
                    vatXmlCheck.valid
                      ? 'border-[#2E6B47]/35 bg-[#EBF9F1] text-[#1E4B32]'
                      : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
                  }`}
                >
                  <p className="font-semibold">{vatXmlCheck.summary}</p>
                  {vatXmlCheck.errors.length > 0 ? (
                    <p className="mt-0.5">{vatXmlCheck.errors.join(' · ')}</p>
                  ) : null}
                </div>
              ) : null}
            </div>
            <select
              required
              value={vatPoId}
              onChange={(e) => setVatPoId(e.target.value)}
              className="rounded-xl border border-[#2E5A8B]/30 bg-white px-3 py-2"
            >
              <option value="">— Chọn PO nhập kho —</option>
              {purchaseOrders.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.poNumber} · {p.supplierName}
                </option>
              ))}
            </select>
            <input
              type="text"
              required
              value={vatInvoiceNo}
              onChange={(e) => setVatInvoiceNo(e.target.value)}
              placeholder="Số hóa đơn (VD: 00001234)"
              className="rounded-xl border border-[#2E5A8B]/30 bg-white px-3 py-2"
            />
            <input
              type="text"
              value={vatSymbol}
              onChange={(e) => setVatSymbol(e.target.value)}
              placeholder="Ký hiệu (1C26TAA)"
              className="rounded-xl border border-[#2E5A8B]/30 bg-white px-3 py-2"
            />
            <input
              type="date"
              value={vatDate}
              onChange={(e) => setVatDate(e.target.value)}
              className="rounded-xl border border-[#2E5A8B]/30 bg-white px-3 py-2"
            />
            <input
              type="text"
              value={vatTaxCode}
              onChange={(e) => setVatTaxCode(e.target.value)}
              placeholder="MST Người bán (10 hoặc 13 số)"
              className="rounded-xl border border-[#2E5A8B]/30 bg-white px-3 py-2 font-mono"
            />
            <input
              type="number"
              min={0}
              required
              value={vatSubtotal}
              onChange={(e) => setVatSubtotal(Math.max(0, Number(e.target.value) || 0))}
              placeholder="Tiền hàng chưa VAT (VND)"
              className="rounded-xl border border-[#2E5A8B]/30 bg-white px-3 py-2"
            />
            <input
              type="number"
              min={0}
              max={20}
              value={vatRatePct}
              onChange={(e) => setVatRatePct(Math.max(0, Number(e.target.value) || 0))}
              placeholder="Thuế suất VAT (%)"
              className="rounded-xl border border-[#2E5A8B]/30 bg-white px-3 py-2"
            />
            <input
              type="text"
              value={vatPdfUrl}
              onChange={(e) => setVatPdfUrl(e.target.value)}
              placeholder="URL file PDF hóa đơn"
              className="rounded-xl border border-[#2E5A8B]/30 bg-white px-3 py-2"
            />
            <input
              type="text"
              value={vatXmlUrl}
              onChange={(e) => setVatXmlUrl(e.target.value)}
              placeholder="URL file XML TT78"
              className="rounded-xl border border-[#2E5A8B]/30 bg-white px-3 py-2"
            />
            <div className="md:col-span-4 flex justify-end">
              <button
                type="submit"
                disabled={busyKey === 'submit-vat'}
                className="rounded-full bg-[#1E4066] px-5 py-2 font-semibold text-white"
              >
                Lưu Hóa Đơn &amp; Chạy Đối Soát 3 Chiều (PO ↔ GRN ↔ HĐ)
              </button>
            </div>
          </form>
        ) : null}

        <div className="mt-4 w-full overflow-x-auto">
          <table className="w-full min-w-[900px] text-left text-xs">
            <thead>
              <tr className="border-b border-[#B08A4A]/25 text-[11px] uppercase tracking-wider text-[#7A6A5B]">
                <th className="py-2 pr-3">PO / GRN</th>
                <th className="py-2 pr-3">Xưởng / Pháp lý</th>
                <th className="py-2 pr-3">Trạng thái</th>
                {showCostData ? (
                  <>
                    <th className="py-2 pr-3">Tiền hàng</th>
                    <th className="py-2 pr-3">Cọc / RTV trừ</th>
                    <th className="py-2 pr-3">Còn phải trả</th>
                  </>
                ) : null}
                <th className="py-2 text-right">Hành động đối soát &amp; chi tiền</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#B08A4A]/15">
              {payablesPag.paginatedItems.length === 0 ? (
                <tr>
                  <td
                    colSpan={showCostData ? 7 : 4}
                    className="py-8 text-center text-xs text-[#7A6A5B]"
                  >
                    Chưa có khoản công nợ xưởng / nhà cung cấp nào.
                  </td>
                </tr>
              ) : (
                payablesPag.paginatedItems.map((pay) => {
                  const sup = supplierMap.get(pay.supplierId);
                  const supplierLabel = sup?.name || pay.supplierId.slice(0, 8);
                  const taxType =
                    pay.supplierTaxType ?? sup?.supplierTaxType ?? SupplierTaxType.HOUSEHOLD_WORKSHOP;
                  const deposit = pay.depositDeductedVnd ?? 0;
                  const debit = pay.debitOffsetVnd ?? 0;
                  const paid = pay.paidAmountVnd ?? 0;
                  const balance =
                    pay.balanceDueVnd ?? Math.max(0, pay.amountPayableVnd - deposit - debit - paid);
                  const isPaid = pay.status === SupplierPayableStatus.PAID || balance <= 0;

                  return (
                    <tr key={pay.id} className="hover:bg-[#FBF7EF]/50">
                      <td className="whitespace-nowrap py-3 pr-3 font-mono tabular-nums">
                        <p className="font-semibold text-[#1C1410]">{pay.poNumber || pay.poId?.slice(0, 8)}</p>
                        <p className="text-[10px] text-[#7A6A5B]">{pay.grnNumber || pay.grnId.slice(0, 8)}</p>
                      </td>
                      <td className="py-3 pr-3">
                        <p
                          title={sup?.name || pay.supplierId}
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
                        <span
                          className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] ${PAYABLE_STATUS_STYLE[pay.status] || ''}`}
                        >
                          {pay.status}
                        </span>
                      </td>
                      {showCostData ? (
                        <>
                          <td className="whitespace-nowrap py-3 pr-3 font-mono tabular-nums">
                            {FORMAT_VND(pay.amountPayableVnd)}
                          </td>
                          <td className="whitespace-nowrap py-3 pr-3 font-mono text-[11px] tabular-nums text-[#8B2E2E]">
                            {deposit > 0 ? <div>Cọc: -{FORMAT_VND(deposit)}</div> : null}
                            {debit > 0 ? <div>RTV: -{FORMAT_VND(debit)}</div> : null}
                            {paid > 0 ? <div className="text-[#1E4B32]">Đã trả: {FORMAT_VND(paid)}</div> : null}
                            {deposit === 0 && debit === 0 && paid === 0 ? '—' : null}
                          </td>
                          <td className="whitespace-nowrap py-3 pr-3 font-mono font-bold tabular-nums text-[#8A672C]">
                            {FORMAT_VND(balance)}
                          </td>
                        </>
                      ) : null}
                      <td className="whitespace-nowrap py-3 text-right">
                        <div className="inline-flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                          {taxType === SupplierTaxType.HOUSEHOLD_WORKSHOP && !pay.invoiceId && !isPaid ? (
                            <button
                              type="button"
                              disabled={busyKey === `stmt-hh-${pay.id}`}
                              onClick={() => void handleGenerateHouseholdStatement(pay)}
                              className="shrink-0 whitespace-nowrap rounded-lg border border-[#B08A4A]/50 bg-[#FFF8EB] px-2.5 py-1 text-[11px] font-medium text-[#8A5A12]"
                            >
                              📋 Lập Bảng Kê (0% VAT)
                            </button>
                          ) : null}
                          {!isPaid ? (
                            <button
                              type="button"
                              data-testid={`vietqr-btn-${pay.id}`}
                              onClick={() => void openVietQrPayoutModal(pay)}
                              className="shrink-0 whitespace-nowrap rounded-lg bg-[#1C1410] px-3 py-1 text-[11px] font-semibold text-[#EBCF8F]"
                            >
                              📱 Quét VietQR / Chi trả
                            </button>
                          ) : (
                            <span className="whitespace-nowrap text-[11px] font-medium text-[#1E4B32]">
                              ✓ Đã tất toán
                            </span>
                          )}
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
          page={payablesPag.page}
          pageSize={payablesPag.pageSize}
          totalItems={payablesPag.totalItems}
          onPageChange={payablesPag.setPage}
          onPageSizeChange={payablesPag.setPageSize}
          pageSizeOptions={payablesPag.pageSizeOptions}
          itemLabel="khoản công nợ"
          className="mt-3 rounded-2xl border border-[#B08A4A]/20"
        />
      </section>

      {/* SECTION 2: INVOICES & INTERNAL STATEMENTS (2 LEGAL MODES) */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-5">
        <h4 className="text-sm font-semibold text-[#1C1410]">
          Chứng Từ Đối Soát: Hóa Đơn VAT (DN) &amp; Bảng Kê Tiền Hàng (Hộ KD) ({invoices.length})
        </h4>
        <div className="mt-3 space-y-2">
          {invoicesPag.paginatedItems.length === 0 ? (
            <p className="rounded-2xl border border-[#B08A4A]/20 bg-[#FBF7EF]/50 p-5 text-center text-xs text-[#7A6A5B]">
              Chưa có chứng từ đối soát nào.
            </p>
          ) : (
            invoicesPag.paginatedItems.map((inv) => (
              <div
                key={inv.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/50 px-4 py-3 text-xs"
              >
                <div className="min-w-0">
                  <p className="font-mono font-semibold text-[#1C1410]">
                    {inv.invoiceNumber}{' '}
                    <span className="whitespace-nowrap rounded-full border border-[#B08A4A]/40 bg-white px-2 py-0.5 text-[10px] font-normal">
                      {inv.docType === SupplierInvoiceDocType.INTERNAL_STATEMENT
                        ? 'Bảng Kê Hộ KD (0% VAT)'
                        : `HĐ VAT ${inv.vatRatePct}%`}
                    </span>
                  </p>
                  <p
                    title={`PO: ${inv.poNumber} · ${inv.supplierName ?? ''}`}
                    className="mt-0.5 max-w-[420px] truncate text-[11px] tabular-nums text-[#5C4B41]"
                  >
                    PO: {inv.poNumber} · {inv.supplierName}
                    {showCostData ? ` · Tổng: ${FORMAT_VND(inv.totalAmountVnd)}` : ''}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <span className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] ${MATCH_STATUS_STYLE[inv.matchStatus]}`}>
                    {inv.matchStatus}
                  </span>
                  <button
                    type="button"
                    disabled={busyKey === `pdf-${inv.id}`}
                    onClick={() => void handleDownloadStatementPdf(inv)}
                    className="shrink-0 whitespace-nowrap rounded-lg border border-[#B08A4A]/45 bg-white px-2.5 py-1 text-[11px] text-[#1C1410]"
                  >
                    📄 Tải PDF Bảng Kê
                  </button>
                  {inv.matchStatus === 'VARIANCE_HOLD' ? (
                    <button
                      type="button"
                      disabled={busyKey === `match-${inv.id}`}
                      onClick={() => void handleMatchInvoice(inv.id, true)}
                      className="shrink-0 whitespace-nowrap rounded-lg bg-[#8B2E2E] px-2.5 py-1 text-[11px] font-semibold text-white"
                    >
                      Duyệt ngoại lệ AP
                    </button>
                  ) : null}
                </div>
              </div>
            ))
          )}
        </div>
        <PaginationBar
          page={invoicesPag.page}
          pageSize={invoicesPag.pageSize}
          totalItems={invoicesPag.totalItems}
          onPageChange={invoicesPag.setPage}
          onPageSizeChange={invoicesPag.setPageSize}
          pageSizeOptions={invoicesPag.pageSizeOptions}
          itemLabel="chứng từ"
          compact
          className="mt-3 rounded-2xl border border-[#B08A4A]/20"
        />
      </section>

      {/* SECTION 3: MONTHLY STATEMENTS */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h4 className="text-sm font-semibold text-[#1C1410]">
            Sổ Chốt Công Nợ Tháng ({statements.length})
          </h4>
          <form onSubmit={(e) => void handleGenerateMonthlyStatement(e)} className="flex flex-wrap gap-2 text-xs">
            <select
              value={stmtSupplierId || suppliers[0]?.id || ''}
              onChange={(e) => setStmtSupplierId(e.target.value)}
              className="rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-1.5"
            >
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.code} · {s.name}
                </option>
              ))}
            </select>
            <input
              type="month"
              value={stmtMonth}
              onChange={(e) => setStmtMonth(e.target.value)}
              className="rounded-xl border border-[#B08A4A]/35 px-3 py-1.5"
            />
            <button
              type="submit"
              disabled={busyKey === 'gen-stmt'}
              className="rounded-full bg-[#1C1410] px-4 py-1.5 font-semibold text-[#EBCF8F]"
            >
              Chốt sổ tháng
            </button>
          </form>
        </div>

        <div className="mt-3 grid gap-2 md:grid-cols-2">
          {statementsPag.paginatedItems.map((st) => (
            <div key={st.id} className="rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/45 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-mono font-semibold tabular-nums">
                  {st.statementNumber} ({st.periodMonth})
                </span>
                <span className={`shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] ${STATEMENT_STATUS_STYLE[st.status]}`}>
                  {st.status}
                </span>
              </div>
              {showCostData ? (
                <p className="mt-1 font-mono text-[11px] tabular-nums text-[#5C4B41]">
                  Phát sinh: {FORMAT_VND(st.invoicedTotalVnd)} · RTV: -{FORMAT_VND(st.debitNotesTotalVnd)} · Đã trả: {FORMAT_VND(st.paidTotalVnd)} · Dư cuối: <strong>{FORMAT_VND(st.closingBalanceVnd)}</strong>
                </p>
              ) : null}
            </div>
          ))}
        </div>
        <PaginationBar
          page={statementsPag.page}
          pageSize={statementsPag.pageSize}
          totalItems={statementsPag.totalItems}
          onPageChange={statementsPag.setPage}
          onPageSizeChange={statementsPag.setPageSize}
          pageSizeOptions={statementsPag.pageSizeOptions}
          itemLabel="sổ công nợ"
          compact
          className="mt-3 rounded-2xl border border-[#B08A4A]/20"
        />
      </section>

      {/* DYNAMIC VIETQR & UNC PAYMENT ADVICE MODAL */}
      {vietQrModal ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-3xl border border-[#B08A4A]/40 bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#B08A4A]/25 pb-3">
              <div>
                <p className="ledger-eyebrow text-[#8A672C]">VietQR Napas 247 · Chi Trả Xưởng / NCC</p>
                <h4 className="font-editorial text-2xl text-[#1C1410]">
                  Thanh toán {vietQrModal.payable.poNumber}
                </h4>
              </div>
              <button
                type="button"
                onClick={() => setVietQrModal(null)}
                className="rounded-full border border-[#B08A4A]/35 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            {vietQrModal.loading ? (
              <p className="py-8 text-center text-xs text-[#7A6A5B]">Đang sinh mã VietQR động...</p>
            ) : vietQrModal.error ? (
              <p className="mt-4 rounded-2xl border border-[#8B2E2E]/35 bg-[#FFF5F4] p-3 text-xs text-[#8B2E2E]">
                {vietQrModal.error}
              </p>
            ) : vietQrModal.qr ? (
              <div className="mt-4 grid gap-5 md:grid-cols-2">
                {/* Left: Scannable ISO QR SVG + Bank Details */}
                <div className="flex flex-col items-center rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-4 text-center">
                  <div
                    data-testid="vietqr-svg-container"
                    className="rounded-xl border border-[#B08A4A]/30 bg-white p-2 shadow-sm"
                    dangerouslySetInnerHTML={{ __html: vietQrModal.qr.qrSvg }}
                  />
                  <p className="mt-3 text-xs font-semibold text-[#1C1410]">
                    {vietQrModal.qr.bankName} (BIN: {vietQrModal.qr.bankBin})
                  </p>
                  <p className="font-mono text-sm font-bold text-[#8A672C]">
                    {vietQrModal.qr.bankAccountNo}
                  </p>
                  <p className="text-[11px] text-[#5C4B41]">{vietQrModal.qr.bankAccountHolder}</p>
                  <p className="mt-2 rounded-lg bg-white px-3 py-1 font-mono text-xs text-[#1C1410]">
                    Nội dung CK: <strong>{vietQrModal.qr.transferContent}</strong>
                  </p>
                  <div className="mt-3 w-full space-y-0.5 border-t border-[#B08A4A]/20 pt-2 text-left font-mono text-[11px] text-[#5C4B41]">
                    <div>Tiền hàng: {FORMAT_VND(vietQrModal.qr.balanceFormula.grossAmountVnd)}</div>
                    {vietQrModal.qr.balanceFormula.vatAmountVnd > 0 ? (
                      <div>+ VAT: {FORMAT_VND(vietQrModal.qr.balanceFormula.vatAmountVnd)}</div>
                    ) : null}
                    <div>- Cọc đã trả: {FORMAT_VND(vietQrModal.qr.balanceFormula.depositDeductedVnd)}</div>
                    <div>- RTV cấn trừ: {FORMAT_VND(vietQrModal.qr.balanceFormula.debitOffsetVnd)}</div>
                    <div>- Đã chi trước: {FORMAT_VND(vietQrModal.qr.balanceFormula.paidAmountVnd)}</div>
                    <div className="font-bold text-[#1C1410]">
                      = Cần chuyển: {FORMAT_VND(vietQrModal.qr.balanceFormula.balanceDueVnd)}
                    </div>
                  </div>
                </div>

                {/* Right: Record Payment + UNC Payment Advice Photo */}
                <form onSubmit={(e) => void handlePaySubmit(e)} className="space-y-3 text-xs">
                  <h5 className="font-semibold text-[#1C1410]">Ghi nhận thanh toán &amp; Lưu ảnh Ủy nhiệm chi (UNC)</h5>
                  <label className="block text-[#5C4B41]">
                    Loại đợt chi
                    <select
                      value={payType}
                      onChange={(e) => setPayType(e.target.value as SupplierPaymentType)}
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2"
                    >
                      <option value={SupplierPaymentType.DEPOSIT}>DEPOSIT · Thanh toán cọc</option>
                      <option value={SupplierPaymentType.INSTALLMENT}>INSTALLMENT · Thanh toán đợt</option>
                      <option value={SupplierPaymentType.FINAL_SETTLEMENT}>FINAL_SETTLEMENT · Tất toán cuối</option>
                    </select>
                  </label>
                  <label className="block text-[#5C4B41]">
                    Số tiền chuyển (VND)
                    <input
                      type="number"
                      min={1}
                      required
                      value={payAmount}
                      onChange={(e) => setPayAmount(Math.max(1, Number(e.target.value) || 0))}
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 font-mono"
                    />
                  </label>
                  <label className="block text-[#5C4B41]">
                    Mã giao dịch ngân hàng (Bank Ref)
                    <input
                      type="text"
                      required
                      value={payBankRef}
                      onChange={(e) => setPayBankRef(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 font-mono"
                    />
                  </label>
                  <label className="block text-[#5C4B41]">
                    Ảnh chụp Ủy nhiệm chi (payment_advice_url)
                    <input
                      type="text"
                      value={payAdviceUrl}
                      onChange={(e) => setPayAdviceUrl(e.target.value)}
                      placeholder="https://... (ảnh chụp UNC gửi xưởng qua Zalo)"
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2"
                    />
                  </label>
                  <label className="block text-[#5C4B41]">
                    Ghi chú kế toán
                    <input
                      type="text"
                      value={payNote}
                      onChange={(e) => setPayNote(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2"
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={busyKey === 'pay-submit'}
                    className="w-full rounded-full bg-[#2E6B47] px-4 py-2.5 font-semibold text-white hover:bg-[#235437]"
                  >
                    {busyKey === 'pay-submit' ? 'Đang ghi sổ...' : '✓ Xác nhận Đã Chuyển Khoản & Cập Nhật SLA'}
                  </button>

                  {installments.length > 0 ? (
                    <div className="pt-2">
                      <p className="text-[11px] font-semibold text-[#7A6A5B]">
                        Lịch sử các đợt đã chi ({installments.length}):
                      </p>
                      <ul className="mt-1 space-y-1 text-[11px] text-[#5C4B41]">
                        {installmentsPag.paginatedItems.map((ins) => (
                          <li key={ins.id} className="font-mono tabular-nums">
                            Đợt #{ins.installmentNo} ({ins.paymentType || 'INSTALLMENT'}): {FORMAT_VND(ins.amountVnd)} · Ref {ins.bankReference} ({formatDateTime(ins.paidAt)})
                          </li>
                        ))}
                      </ul>
                      <PaginationBar
                        page={installmentsPag.page}
                        pageSize={installmentsPag.pageSize}
                        totalItems={installmentsPag.totalItems}
                        onPageChange={installmentsPag.setPage}
                        onPageSizeChange={installmentsPag.setPageSize}
                        pageSizeOptions={installmentsPag.pageSizeOptions}
                        itemLabel="đợt chi"
                        compact
                        className="mt-2 rounded-xl border border-[#B08A4A]/20"
                      />
                    </div>
                  ) : null}
                </form>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
