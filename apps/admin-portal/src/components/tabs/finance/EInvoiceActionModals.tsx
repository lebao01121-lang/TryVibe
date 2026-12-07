'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  BuyerVatType,
  EInvoiceKind,
  EInvoiceProvider,
  Role,
  TT78_SERIES_SYMBOL_REGEX,
  formatRoleLabelVi,
  numberToVietnameseDongWords,
  validateVietnamTaxCode,
  type BuyerVatInfo,
  type EInvoiceAuditLogDTO,
  type EInvoiceDTO,
  type EInvoiceSeriesDTO,
} from '@atelier/contracts';
import { adminFetch, extractList } from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '../../PaginationBar';
import {
  EINVOICE_KIND_META,
  EINVOICE_PROVIDER_LABEL,
  EINVOICE_STATUS_META,
  FORMAT_VND,
  formatDateTimeVi,
  formatInvoiceDisplayNo,
  type FinanceNotifyPayload,
} from './einvoice-utils';

function getModalTokens(darkMode: boolean) {
  return {
    cardCls: darkMode
      ? 'border-[#B08A4A]/35 bg-[#1A130E] text-[#FBF7EF]'
      : 'border-[#B08A4A]/35 bg-[#FFFDF9] text-[#1C1410]',
    subCardCls: darkMode
      ? 'border-[#B08A4A]/25 bg-[#231912] text-[#FBF7EF]'
      : 'border-[#B08A4A]/20 bg-[#FBF7EF] text-[#1C1410]',
    mutedCls: darkMode ? 'text-[#B4A391]' : 'text-[#7A6A5B]',
    secondaryCls: darkMode ? 'text-[#DFD2C2]' : 'text-[#5C4B41]',
    goldTextCls: darkMode ? 'text-[#EBCF8F]' : 'text-[#8A672C]',
    inputCls: darkMode
      ? 'border-[#B08A4A]/35 bg-[#140E0A] text-[#FBF7EF] placeholder:text-[#8E7D6B] focus:border-[#EBCF8F]'
      : 'border-[#B08A4A]/35 bg-white text-[#1C1410] placeholder:text-[#7A6A5B] focus:border-[#1C1410]',
  };
}

// ============================================================================
// 1. Create Series Modal (SUPER_ADMIN / einvoice.manage ONLY)
// ============================================================================

export interface CreateEInvoiceSeriesModalProps {
  open: boolean;
  darkMode?: boolean;
  onClose: () => void;
  onCreated: () => Promise<void> | void;
  onNotify: (payload: FinanceNotifyPayload) => void;
}

export function CreateEInvoiceSeriesModal({
  open,
  darkMode = false,
  onClose,
  onCreated,
  onNotify,
}: CreateEInvoiceSeriesModalProps) {
  const [formCode, setFormCode] = useState('1');
  const [symbol, setSymbol] = useState('1C26TTR');
  const [provider, setProvider] = useState<EInvoiceProvider>(
    EInvoiceProvider.SANDBOX_LOCAL,
  );
  const [defaultVatRatePct, setDefaultVatRatePct] = useState(8);
  const [sellerLegalName, setSellerLegalName] = useState(
    'CÔNG TY TNHH TRYVIBE FASHION ATELIER',
  );
  const [sellerTaxCode, setSellerTaxCode] = useState('0109998888');
  const [sellerAddress, setSellerAddress] = useState(
    '28 Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, Thành phố Hà Nội',
  );
  const [taxAuthorityRegNo, setTaxAuthorityRegNo] = useState('');
  const [startSeq, setStartSeq] = useState(0);
  const [isActive, setIsActive] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const symbolValid = useMemo(
    () => TT78_SERIES_SYMBOL_REGEX.test(symbol.trim()),
    [symbol],
  );
  const mstCheck = useMemo(
    () => validateVietnamTaxCode(sellerTaxCode),
    [sellerTaxCode],
  );

  if (!open) return null;

  const t = getModalTokens(darkMode);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (!symbolValid) {
      setError(
        'Ký hiệu hóa đơn phải đúng chuẩn TT 78 (ví dụ: 1C26TTR, 1K26TTR).',
      );
      return;
    }
    if (!mstCheck.valid) {
      setError(mstCheck.error || 'Mã số thuế người bán không hợp lệ.');
      return;
    }

    setSubmitting(true);
    const res = await adminFetch<EInvoiceSeriesDTO>(
      '/api/v1/admin/einvoices/series',
      {
        method: 'POST',
        body: JSON.stringify({
          formCode: formCode.trim() || '1',
          symbol: symbol.trim().toUpperCase(),
          provider,
          defaultVatRatePct: Number(defaultVatRatePct),
          sellerLegalName: sellerLegalName.trim(),
          sellerTaxCode: mstCheck.normalized,
          sellerAddress: sellerAddress.trim(),
          taxAuthorityRegNo: taxAuthorityRegNo.trim() || undefined,
          startSeq: Math.max(0, Math.trunc(Number(startSeq) || 0)),
          isActive,
        }),
      },
    );
    setSubmitting(false);

    if (res.ok) {
      onNotify({
        kind: 'success',
        title: 'TẠO DẢI KÝ HIỆU HĐĐT',
        message: `Đã khởi tạo dải ký hiệu ${symbol.trim().toUpperCase()} (${provider}) thành công.`,
      });
      await onCreated();
      onClose();
    } else {
      setError(
        res.error?.message ||
          `Không thể tạo dải ký hiệu HĐĐT. Kiểm tra quyền ${formatRoleLabelVi(Role.SUPER_ADMIN)} (einvoice.manage) & 2FA.`,
      );
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Tạo dải ký hiệu Hóa đơn Điện tử mới"
      data-testid="modal-create-einvoice-series"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/70 p-4 backdrop-blur-xs"
    >
      <form
        onSubmit={handleSubmit}
        className={`max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-3xl border p-6 shadow-2xl ${t.cardCls}`}
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
          <div>
            <p className={`ledger-eyebrow ${t.goldTextCls}`}>
              Circular 78/2021/TT-BTC · Dải ký hiệu &amp; Cổng HĐĐT
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl">
              Tạo dải ký hiệu Hóa đơn Điện tử mới
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
          >
            Đóng
          </button>
        </div>

        <div className="mt-4 grid gap-3.5 text-xs sm:grid-cols-2">
          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Ký hiệu mẫu số (KHMSHDon) *
            </span>
            <input
              type="text"
              required
              value={formCode}
              onChange={(e) => setFormCode(e.target.value)}
              placeholder="1"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Ký hiệu HĐĐT (KHHDon) *
            </span>
            <input
              type="text"
              required
              data-testid="series-symbol-input"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value.toUpperCase())}
              placeholder="1C26TTR"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono uppercase outline-none ${t.inputCls}`}
            />
            {symbol.trim() ? (
              <p
                className={`mt-1 font-mono text-[10px] ${
                  symbolValid
                    ? darkMode
                      ? 'text-emerald-300'
                      : 'text-[#1E4B32]'
                    : 'text-[#8B2E2E] dark:text-rose-300'
                }`}
              >
                {symbolValid
                  ? '✓ Ký hiệu hợp chuẩn TT 78'
                  : '✕ Ví dụ hợp lệ: 1C26TTR, 1K26TTR'}
              </p>
            ) : null}
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Nhà cung cấp dịch vụ HĐĐT *
            </span>
            <select
              value={provider}
              onChange={(e) => setProvider(e.target.value as EInvoiceProvider)}
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${t.inputCls}`}
            >
              {Object.values(EInvoiceProvider).map((p) => (
                <option key={p} value={p}>
                  {EINVOICE_PROVIDER_LABEL[p]}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Thuế suất GTGT mặc định (%) *
            </span>
            <div className="mt-1 flex items-center gap-2">
              <input
                type="number"
                min={0}
                max={20}
                step={1}
                required
                value={defaultVatRatePct}
                onChange={(e) => setDefaultVatRatePct(Number(e.target.value))}
                className={`w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
              />
              {[0, 8, 10].map((rate) => (
                <button
                  key={rate}
                  type="button"
                  onClick={() => setDefaultVatRatePct(rate)}
                  className={`rounded-lg border px-2.5 py-2 font-mono text-[10.5px] ${
                    defaultVatRatePct === rate
                      ? 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                      : 'border-[#B08A4A]/35'
                  }`}
                >
                  {rate}%
                </button>
              ))}
            </div>
          </label>

          <label className="block sm:col-span-2">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Tên pháp nhân người bán (NBan) *
            </span>
            <input
              type="text"
              required
              value={sellerLegalName}
              onChange={(e) => setSellerLegalName(e.target.value)}
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Mã số thuế người bán (MST) *
            </span>
            <input
              type="text"
              required
              value={sellerTaxCode}
              onChange={(e) => setSellerTaxCode(e.target.value)}
              placeholder="0109998888"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
            />
            {sellerTaxCode.trim() ? (
              <p
                className={`mt-1 font-mono text-[10px] ${
                  mstCheck.valid
                    ? darkMode
                      ? 'text-emerald-300'
                      : 'text-[#1E4B32]'
                    : 'text-[#8B2E2E] dark:text-rose-300'
                }`}
              >
                {mstCheck.valid
                  ? `✓ MST hợp lệ (${mstCheck.normalized})`
                  : mstCheck.error}
              </p>
            ) : null}
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Số bắt đầu (currentSeq)
            </span>
            <input
              type="number"
              min={0}
              max={99999998}
              value={startSeq}
              onChange={(e) => setStartSeq(Number(e.target.value))}
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block sm:col-span-2">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Địa chỉ đăng ký kinh doanh *
            </span>
            <input
              type="text"
              required
              value={sellerAddress}
              onChange={(e) => setSellerAddress(e.target.value)}
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Số tờ khai ĐK CQT (01/ĐKTĐ-HĐĐT)
            </span>
            <input
              type="text"
              value={taxAuthorityRegNo}
              onChange={(e) => setTaxAuthorityRegNo(e.target.value)}
              placeholder="VD: 01DKTD-2026-0001"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
            />
          </label>

          <label className="flex items-center gap-2.5 self-end rounded-xl border border-[#B08A4A]/25 px-3 py-2.5">
            <input
              type="checkbox"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
              className="h-4 w-4 accent-[#B08A4A]"
            />
            <span className={t.secondaryCls}>
              Kích hoạt làm dải ký hiệu phát hành mặc định
            </span>
          </label>
        </div>

        {error ? (
          <p
            role="alert"
            className="mt-4 rounded-xl border border-[#8B2E2E]/40 bg-[#FFF5F4] px-3.5 py-2.5 text-xs text-[#8B2E2E] dark:bg-rose-950/45 dark:text-rose-200"
          >
            {error}
          </p>
        ) : null}

        <div className="mt-5 flex justify-end gap-2 border-t border-[#B08A4A]/20 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
          >
            Hủy
          </button>
          <button
            type="submit"
            disabled={submitting || !symbolValid || !mstCheck.valid}
            data-testid="series-submit-btn"
            className={`rounded-full px-6 py-2 text-xs font-semibold uppercase tracking-[0.14em] disabled:opacity-45 ${
              darkMode
                ? 'bg-[#EBCF8F] text-[#1C1410]'
                : 'bg-[#1C1410] text-[#EBCF8F]'
            }`}
          >
            {submitting ? 'Đang khởi tạo...' : 'Tạo dải ký hiệu'}
          </button>
        </div>
      </form>
    </div>
  );
}

// ============================================================================
// 2. Issue E-Invoice Modal (for existing DRAFT/REQUESTED OR new orderCode)
// ============================================================================

export interface IssueEInvoiceModalProps {
  mode: 'BY_ID' | 'BY_ORDER';
  invoice?: EInvoiceDTO | null;
  open: boolean;
  seriesList: readonly EInvoiceSeriesDTO[];
  darkMode?: boolean;
  onClose: () => void;
  onDone: () => Promise<void> | void;
  onNotify: (payload: FinanceNotifyPayload) => void;
}

export function IssueEInvoiceModal({
  mode,
  invoice,
  open,
  seriesList,
  darkMode = false,
  onClose,
  onDone,
  onNotify,
}: IssueEInvoiceModalProps) {
  const activeSeries = useMemo(
    () => seriesList.find((s) => s.isActive) ?? seriesList[0] ?? null,
    [seriesList],
  );

  const [orderCode, setOrderCode] = useState('');
  const [seriesId, setSeriesId] = useState(activeSeries?.id ?? '');
  const [vatRatePct, setVatRatePct] = useState<number>(
    activeSeries?.defaultVatRatePct ?? 8,
  );
  const [buyerType, setBuyerType] = useState<BuyerVatType>(
    BuyerVatType.CORPORATE,
  );
  const [taxCode, setTaxCode] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [fullName, setFullName] = useState('');
  const [taxAddress, setTaxAddress] = useState('');
  const [invoiceEmail, setInvoiceEmail] = useState('');
  const [sendEmailImmediately, setSendEmailImmediately] = useState(true);
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (mode === 'BY_ID' && invoice) {
      setOrderCode(invoice.orderCode);
      setSeriesId(invoice.seriesId || activeSeries?.id || '');
      setVatRatePct(invoice.vatRatePct ?? activeSeries?.defaultVatRatePct ?? 8);
      setBuyerType(invoice.buyerType ?? BuyerVatType.PERSONAL);
      setTaxCode(invoice.buyerTaxCode ?? '');
      setCompanyName(invoice.buyerCompanyName ?? '');
      setFullName(invoice.buyerFullName ?? '');
      setTaxAddress(invoice.buyerAddress ?? '');
      setInvoiceEmail(invoice.buyerEmail ?? '');
    } else {
      setOrderCode('');
      setSeriesId(activeSeries?.id ?? '');
      setVatRatePct(activeSeries?.defaultVatRatePct ?? 8);
      setBuyerType(BuyerVatType.CORPORATE);
      setTaxCode('');
      setCompanyName('');
      setFullName('');
      setTaxAddress('');
      setInvoiceEmail('');
    }
    setSendEmailImmediately(true);
    setNote('');
  }, [open, mode, invoice, activeSeries]);

  const mstCheck = useMemo(() => {
    const trimmed = taxCode.trim();
    if (!trimmed) {
      return buyerType === BuyerVatType.CORPORATE
        ? {
            valid: false,
            normalized: '',
            error: 'Doanh nghiệp bắt buộc nhập Mã số thuế Việt Nam.',
          }
        : { valid: true, normalized: '' };
    }
    return validateVietnamTaxCode(trimmed);
  }, [taxCode, buyerType]);

  if (!open) return null;
  const t = getModalTokens(darkMode);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (mode === 'BY_ORDER' && !orderCode.trim()) {
      setError('Vui lòng nhập mã đơn hàng (VD: TX-2026-...) cần xuất HĐĐT.');
      return;
    }
    if (!mstCheck.valid) {
      setError(mstCheck.error || 'Mã số thuế không hợp lệ.');
      return;
    }
    if (buyerType === BuyerVatType.CORPORATE && companyName.trim().length < 2) {
      setError('Doanh nghiệp bắt buộc nhập tên công ty trên hóa đơn VAT.');
      return;
    }

    const buyerVatInfo: BuyerVatInfo = {
      buyerType,
      taxCode: mstCheck.normalized || null,
      companyName: companyName.trim() || null,
      fullName: fullName.trim() || null,
      taxAddress: taxAddress.trim() || null,
      invoiceEmail: invoiceEmail.trim() || null,
    };

    setSubmitting(true);
    const endpoint =
      mode === 'BY_ID' && invoice
        ? `/api/v1/admin/einvoices/${encodeURIComponent(invoice.id)}/issue`
        : '/api/v1/admin/einvoices/issue-for-order';

    const payload =
      mode === 'BY_ID'
        ? {
            ...(seriesId ? { seriesId } : {}),
            vatRatePct: Number(vatRatePct),
            buyerVatInfo,
            sendEmailImmediately,
            ...(note.trim() ? { note: note.trim() } : {}),
          }
        : {
            orderCode: orderCode.trim(),
            ...(seriesId ? { seriesId } : {}),
            vatRatePct: Number(vatRatePct),
            buyerVatInfo,
            sendEmailImmediately,
            ...(note.trim() ? { note: note.trim() } : {}),
          };

    const res = await adminFetch<EInvoiceDTO>(endpoint, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    setSubmitting(false);

    if (res.ok) {
      const issued = res.data;
      onNotify({
        kind: 'success',
        title: 'PHÁT HÀNH HÓA ĐƠN ĐIỆN TỬ',
        message: issued?.invoiceNumber
          ? `Đã phát hành & ký CQT hóa đơn ${formatInvoiceDisplayNo(issued.symbol, issued.invoiceNumber)} cho đơn ${issued.orderCode}.`
          : `Đã phát hành hóa đơn điện tử cho đơn ${orderCode.trim()}.`,
      });
      await onDone();
      onClose();
    } else {
      setError(
        res.error?.message ||
          'Phát hành HĐĐT thất bại. Kiểm tra trạng thái đơn hàng, quyền einvoice.manage & 2FA.',
      );
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Phát hành Hóa đơn Điện tử GTGT"
      data-testid="modal-issue-einvoice"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/70 p-4 backdrop-blur-xs"
    >
      <form
        onSubmit={handleSubmit}
        className={`max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-3xl border p-6 shadow-2xl ${t.cardCls}`}
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
          <div>
            <p className={`ledger-eyebrow ${t.goldTextCls}`}>
              Issue E-Invoice · Cấp số liên tục &amp; Ký số TT 78
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl">
              {mode === 'BY_ID' && invoice
                ? `Phát hành HĐĐT cho đơn ${invoice.orderCode}`
                : 'Phát hành Hóa đơn Điện tử theo mã đơn'}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
          >
            Đóng
          </button>
        </div>

        <div className="mt-4 grid gap-3.5 text-xs sm:grid-cols-2">
          {mode === 'BY_ORDER' ? (
            <label className="block sm:col-span-2">
              <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
                Mã đơn hàng (orderCode) *
              </span>
              <input
                type="text"
                required
                data-testid="issue-order-code-input"
                value={orderCode}
                onChange={(e) => setOrderCode(e.target.value)}
                placeholder="VD: TX-20260501-0001"
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
              />
            </label>
          ) : null}

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Dải ký hiệu phát hành
            </span>
            <select
              value={seriesId}
              onChange={(e) => {
                setSeriesId(e.target.value);
                const found = seriesList.find((s) => s.id === e.target.value);
                if (found) setVatRatePct(found.defaultVatRatePct);
              }}
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${t.inputCls}`}
            >
              {seriesList.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.symbol} (Số kế: {String(s.currentSeq + 1).padStart(8, '0')} · VAT{' '}
                  {s.defaultVatRatePct}%{s.isActive ? ' · Active' : ''})
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Thuế suất VAT (%)
            </span>
            <input
              type="number"
              min={0}
              max={20}
              value={vatRatePct}
              onChange={(e) => setVatRatePct(Number(e.target.value))}
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
            />
          </label>

          <div className="sm:col-span-2">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Đối tượng người mua (NMua)
            </span>
            <div className="mt-1.5 flex gap-2">
              {(
                [
                  [BuyerVatType.CORPORATE, 'Doanh nghiệp / Tổ chức'],
                  [BuyerVatType.PERSONAL, 'Cá nhân'],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setBuyerType(val)}
                  className={`rounded-full px-3.5 py-1.5 text-xs font-medium ${
                    buyerType === val
                      ? darkMode
                        ? 'bg-[#EBCF8F] text-[#1C1410]'
                        : 'bg-[#1C1410] text-[#EBCF8F]'
                      : 'border border-[#B08A4A]/35'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Mã số thuế người mua {buyerType === BuyerVatType.CORPORATE ? '*' : '(tùy chọn)'}
            </span>
            <input
              type="text"
              required={buyerType === BuyerVatType.CORPORATE}
              value={taxCode}
              onChange={(e) => setTaxCode(e.target.value)}
              placeholder="0109998888 hoặc 0109998888-001"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
            />
            {taxCode.trim() ? (
              <p
                className={`mt-1 font-mono text-[10px] ${
                  mstCheck.valid
                    ? darkMode
                      ? 'text-emerald-300'
                      : 'text-[#1E4B32]'
                    : 'text-[#8B2E2E] dark:text-rose-300'
                }`}
              >
                {mstCheck.valid
                  ? `✓ MST hợp lệ (${mstCheck.normalized})`
                  : mstCheck.error}
              </p>
            ) : null}
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Email nhận HĐĐT (PDF &amp; XML)
            </span>
            <input
              type="email"
              value={invoiceEmail}
              onChange={(e) => setInvoiceEmail(e.target.value)}
              placeholder="ketoan@doanhnghiep.vn"
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block sm:col-span-2">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Tên công ty / đơn vị {buyerType === BuyerVatType.CORPORATE ? '*' : '(tùy chọn)'}
            </span>
            <input
              type="text"
              required={buyerType === BuyerVatType.CORPORATE}
              value={companyName}
              onChange={(e) => setCompanyName(e.target.value)}
              placeholder="CÔNG TY TNHH ..."
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Họ tên người mua hàng
            </span>
            <input
              type="text"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="Nguyễn Minh Anh"
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Địa chỉ xuất hóa đơn
            </span>
            <input
              type="text"
              value={taxAddress}
              onChange={(e) => setTaxAddress(e.target.value)}
              placeholder="Số nhà, đường, quận/huyện, tỉnh/TP"
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block sm:col-span-2">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Ghi chú phát hành (lưu audit)
            </span>
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Phát hành theo yêu cầu khách hàng..."
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>

          <label className="flex items-center gap-2 sm:col-span-2">
            <input
              type="checkbox"
              checked={sendEmailImmediately}
              onChange={(e) => setSendEmailImmediately(e.target.checked)}
              className="h-4 w-4 accent-[#B08A4A]"
            />
            <span className={t.secondaryCls}>
              Tự động gửi email kèm PDF &amp; XML tới khách hàng ngay sau khi CQT cấp mã
            </span>
          </label>
        </div>

        {error ? (
          <p
            role="alert"
            className="mt-4 rounded-xl border border-[#8B2E2E]/40 bg-[#FFF5F4] px-3.5 py-2.5 text-xs text-[#8B2E2E] dark:bg-rose-950/45 dark:text-rose-200"
          >
            {error}
          </p>
        ) : null}

        <div className="mt-5 flex justify-end gap-2 border-t border-[#B08A4A]/20 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
          >
            Hủy
          </button>
          <button
            type="submit"
            disabled={submitting || !mstCheck.valid}
            data-testid="issue-einvoice-submit-btn"
            className={`rounded-full px-6 py-2 text-xs font-semibold uppercase tracking-[0.14em] disabled:opacity-45 ${
              darkMode
                ? 'bg-[#EBCF8F] text-[#1C1410]'
                : 'bg-[#1C1410] text-[#EBCF8F]'
            }`}
          >
            {submitting ? 'Đang ký CQT & phát hành...' : 'Phát hành & Ký số'}
          </button>
        </div>
      </form>
    </div>
  );
}

// ============================================================================
// 3. Adjust E-Invoice Modal (SUPER_ADMIN / einvoice.manage ONLY)
// ============================================================================

export interface AdjustEInvoiceModalProps {
  invoice: EInvoiceDTO | null;
  darkMode?: boolean;
  onClose: () => void;
  onDone: () => Promise<void> | void;
  onNotify: (payload: FinanceNotifyPayload) => void;
}

export function AdjustEInvoiceModal({
  invoice,
  darkMode = false,
  onClose,
  onDone,
  onNotify,
}: AdjustEInvoiceModalProps) {
  const [direction, setDirection] = useState<'DECREASE' | 'INCREASE'>(
    'DECREASE',
  );
  const [adjustmentAmountVnd, setAdjustmentAmountVnd] = useState('');
  const [reason, setReason] = useState('');
  const [rmaId, setRmaId] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!invoice) return;
    setDirection('DECREASE');
    setAdjustmentAmountVnd(
      String(Math.max(1000, Math.round(Math.abs(invoice.grandTotalVnd) / 2))),
    );
    setReason('');
    setRmaId('');
    setNote('');
    setError(null);
  }, [invoice]);

  if (!invoice) return null;
  const t = getModalTokens(darkMode);
  const parsedAmount = Math.round(Number(adjustmentAmountVnd) || 0);
  const signedPreview = direction === 'DECREASE' ? -parsedAmount : parsedAmount;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (reason.trim().length < 3) {
      setError('Vui lòng nhập lý do điều chỉnh (tối thiểu 3 ký tự) theo NĐ 123.');
      return;
    }
    if (parsedAmount <= 0) {
      setError('Số tiền điều chỉnh phải lớn hơn 0₫.');
      return;
    }

    setSubmitting(true);
    const res = await adminFetch<EInvoiceDTO>(
      `/api/v1/admin/einvoices/${encodeURIComponent(invoice.id)}/adjust`,
      {
        method: 'POST',
        body: JSON.stringify({
          direction,
          invoiceKind:
            direction === 'DECREASE'
              ? EInvoiceKind.ADJUSTMENT_DECREASE
              : EInvoiceKind.ADJUSTMENT_INCREASE,
          reason: reason.trim(),
          adjustmentAmountVnd: parsedAmount,
          ...(rmaId.trim() ? { rmaId: rmaId.trim() } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        }),
      },
    );
    setSubmitting(false);

    if (res.ok) {
      const created = res.data;
      onNotify({
        kind: 'success',
        title: 'PHÁT HÀNH HĐĐT ĐIỀU CHỈNH',
        message: created?.invoiceNumber
          ? `Đã lập HĐ điều chỉnh ${direction === 'DECREASE' ? 'giảm' : 'tăng'} ${formatInvoiceDisplayNo(created.symbol, created.invoiceNumber)} tham chiếu ${formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)}.`
          : `Đã lập hóa đơn điều chỉnh cho ${formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)}.`,
      });
      await onDone();
      onClose();
    } else {
      setError(
        res.error?.message ||
          'Không thể lập hóa đơn điều chỉnh. Kiểm tra quyền einvoice.manage & trạng thái hóa đơn gốc.',
      );
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Lập Hóa đơn Điện tử Điều chỉnh tăng/giảm"
      data-testid="modal-adjust-einvoice"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/70 p-4 backdrop-blur-xs"
    >
      <form
        onSubmit={handleSubmit}
        className={`w-full max-w-lg rounded-3xl border p-6 shadow-2xl ${t.cardCls}`}
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
          <div>
            <p className={`ledger-eyebrow ${t.goldTextCls}`}>
              NĐ 123 · Điều chỉnh Hóa đơn Điện tử (&lt;TTHDLQuan&gt; TCHDon=2)
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl">
              Điều chỉnh {formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
          >
            Đóng
          </button>
        </div>

        <div className={`mt-4 rounded-2xl border p-3.5 text-xs ${t.subCardCls}`}>
          <p className="font-mono text-[11px]">
            HĐ gốc: <strong>{formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)}</strong> · Đơn{' '}
            <strong>{invoice.orderCode}</strong>
          </p>
          <p className={`mt-0.5 font-mono text-[11px] ${t.mutedCls}`}>
            Tổng thanh toán gốc: {FORMAT_VND(invoice.grandTotalVnd)} (VAT {invoice.vatRatePct}%)
          </p>
        </div>

        <div className="mt-4 space-y-3.5 text-xs">
          <div>
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Loại điều chỉnh *
            </span>
            <div className="mt-1.5 grid grid-cols-2 gap-2">
              <button
                type="button"
                data-testid="adjust-dir-decrease"
                onClick={() => setDirection('DECREASE')}
                className={`rounded-xl border px-3 py-2 text-xs font-medium ${
                  direction === 'DECREASE'
                    ? 'border-[#8B2E2E] bg-[#8B2E2E] text-white'
                    : 'border-[#B08A4A]/35'
                }`}
              >
                Điều chỉnh GIẢM (Âm tiền / RMA)
              </button>
              <button
                type="button"
                data-testid="adjust-dir-increase"
                onClick={() => setDirection('INCREASE')}
                className={`rounded-xl border px-3 py-2 text-xs font-medium ${
                  direction === 'INCREASE'
                    ? 'border-[#1E4066] bg-[#1E4066] text-white'
                    : 'border-[#B08A4A]/35'
                }`}
              >
                Điều chỉnh TĂNG (Bổ sung)
              </button>
            </div>
          </div>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Giá trị điều chỉnh gồm VAT (VND) *
            </span>
            <input
              type="number"
              min={1}
              required
              data-testid="adjust-amount-input"
              value={adjustmentAmountVnd}
              onChange={(e) => setAdjustmentAmountVnd(e.target.value)}
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-sm outline-none ${t.inputCls}`}
            />
            {parsedAmount > 0 ? (
              <p className={`mt-1 text-[11px] italic ${t.mutedCls}`}>
                Bằng chữ: {numberToVietnameseDongWords(signedPreview)}
              </p>
            ) : null}
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Lý do điều chỉnh (Bắt buộc) *
            </span>
            <textarea
              rows={3}
              required
              minLength={3}
              data-testid="adjust-reason-input"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="VD: Điều chỉnh giảm giá trị hàng trả lại theo biên bản RMA..."
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Mã RMA liên kết (tùy chọn)
            </span>
            <input
              type="text"
              value={rmaId}
              onChange={(e) => setRmaId(e.target.value)}
              placeholder="UUID phiếu RMA (nếu điều chỉnh theo RMA)"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Ghi chú kiểm toán bổ sung
            </span>
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>
        </div>

        {error ? (
          <p
            role="alert"
            className="mt-4 rounded-xl border border-[#8B2E2E]/40 bg-[#FFF5F4] px-3.5 py-2.5 text-xs text-[#8B2E2E] dark:bg-rose-950/45 dark:text-rose-200"
          >
            {error}
          </p>
        ) : null}

        <div className="mt-5 flex justify-end gap-2 border-t border-[#B08A4A]/20 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
          >
            Hủy
          </button>
          <button
            type="submit"
            disabled={submitting}
            data-testid="adjust-einvoice-submit-btn"
            className="rounded-full bg-[#1C1410] px-6 py-2 text-xs font-semibold uppercase tracking-[0.14em] text-[#EBCF8F] disabled:opacity-45 dark:bg-[#EBCF8F] dark:text-[#1C1410]"
          >
            {submitting ? 'Đang phát hành HĐ điều chỉnh...' : 'Lập HĐ Điều chỉnh'}
          </button>
        </div>
      </form>
    </div>
  );
}

// ============================================================================
// 4. Replace E-Invoice Modal (SUPER_ADMIN / einvoice.manage ONLY)
// ============================================================================

export interface ReplaceEInvoiceModalProps {
  invoice: EInvoiceDTO | null;
  darkMode?: boolean;
  onClose: () => void;
  onDone: () => Promise<void> | void;
  onNotify: (payload: FinanceNotifyPayload) => void;
}

export function ReplaceEInvoiceModal({
  invoice,
  darkMode = false,
  onClose,
  onDone,
  onNotify,
}: ReplaceEInvoiceModalProps) {
  const [reason, setReason] = useState('');
  const [buyerType, setBuyerType] = useState<BuyerVatType>(
    BuyerVatType.CORPORATE,
  );
  const [taxCode, setTaxCode] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [fullName, setFullName] = useState('');
  const [taxAddress, setTaxAddress] = useState('');
  const [invoiceEmail, setInvoiceEmail] = useState('');
  const [vatRatePct, setVatRatePct] = useState(8);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!invoice) return;
    setReason('');
    setBuyerType(invoice.buyerType ?? BuyerVatType.PERSONAL);
    setTaxCode(invoice.buyerTaxCode ?? '');
    setCompanyName(invoice.buyerCompanyName ?? '');
    setFullName(invoice.buyerFullName ?? '');
    setTaxAddress(invoice.buyerAddress ?? '');
    setInvoiceEmail(invoice.buyerEmail ?? '');
    setVatRatePct(invoice.vatRatePct ?? 8);
    setError(null);
  }, [invoice]);

  const mstCheck = useMemo(() => {
    const trimmed = taxCode.trim();
    if (!trimmed) {
      return buyerType === BuyerVatType.CORPORATE
        ? {
            valid: false,
            normalized: '',
            error: 'Doanh nghiệp bắt buộc nhập Mã số thuế Việt Nam.',
          }
        : { valid: true, normalized: '' };
    }
    return validateVietnamTaxCode(trimmed);
  }, [taxCode, buyerType]);

  if (!invoice) return null;
  const t = getModalTokens(darkMode);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (reason.trim().length < 3) {
      setError('Vui lòng nhập lý do thay thế hóa đơn (tối thiểu 3 ký tự).');
      return;
    }
    if (!mstCheck.valid) {
      setError(mstCheck.error || 'Mã số thuế không hợp lệ.');
      return;
    }

    setSubmitting(true);
    const res = await adminFetch<EInvoiceDTO>(
      `/api/v1/admin/einvoices/${encodeURIComponent(invoice.id)}/replace`,
      {
        method: 'POST',
        body: JSON.stringify({
          reason: reason.trim(),
          vatRatePct: Number(vatRatePct),
          buyerVatInfo: {
            buyerType,
            taxCode: mstCheck.normalized || null,
            companyName: companyName.trim() || null,
            fullName: fullName.trim() || null,
            taxAddress: taxAddress.trim() || null,
            invoiceEmail: invoiceEmail.trim() || null,
          },
        }),
      },
    );
    setSubmitting(false);

    if (res.ok) {
      const created = res.data;
      onNotify({
        kind: 'success',
        title: 'LẬP HÓA ĐƠN THAY THẾ',
        message: created?.invoiceNumber
          ? `Đã lập HĐ thay thế ${formatInvoiceDisplayNo(created.symbol, created.invoiceNumber)} thay thế cho ${formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)}.`
          : `Đã lập hóa đơn thay thế cho ${formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)}.`,
      });
      await onDone();
      onClose();
    } else {
      setError(
        res.error?.message ||
          'Lập hóa đơn thay thế thất bại. Kiểm tra quyền einvoice.manage & dữ liệu người mua.',
      );
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Lập Hóa đơn Điện tử Thay thế"
      data-testid="modal-replace-einvoice"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/70 p-4 backdrop-blur-xs"
    >
      <form
        onSubmit={handleSubmit}
        className={`max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-3xl border p-6 shadow-2xl ${t.cardCls}`}
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
          <div>
            <p className={`ledger-eyebrow ${t.goldTextCls}`}>
              NĐ 123 · Hóa đơn Thay thế (&lt;TTHDLQuan&gt; TCHDon=1)
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl">
              Thay thế {formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
          >
            Đóng
          </button>
        </div>

        <div className="mt-4 grid gap-3.5 text-xs sm:grid-cols-2">
          <label className="block sm:col-span-2">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Lý do lập hóa đơn thay thế *
            </span>
            <textarea
              rows={2}
              required
              minLength={3}
              data-testid="replace-reason-input"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="VD: Sai thông tin mã số thuế hoặc tên đơn vị người mua trên hóa đơn gốc..."
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>

          <div className="sm:col-span-2 flex gap-2">
            {(
              [
                [BuyerVatType.CORPORATE, 'Doanh nghiệp'],
                [BuyerVatType.PERSONAL, 'Cá nhân'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setBuyerType(val)}
                className={`rounded-full px-3.5 py-1.5 text-xs font-medium ${
                  buyerType === val
                    ? darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                    : 'border border-[#B08A4A]/35'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              MST mới {buyerType === BuyerVatType.CORPORATE ? '*' : ''}
            </span>
            <input
              type="text"
              required={buyerType === BuyerVatType.CORPORATE}
              value={taxCode}
              onChange={(e) => setTaxCode(e.target.value)}
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
            />
            {taxCode.trim() ? (
              <p
                className={`mt-1 font-mono text-[10px] ${
                  mstCheck.valid
                    ? darkMode
                      ? 'text-emerald-300'
                      : 'text-[#1E4B32]'
                    : 'text-[#8B2E2E] dark:text-rose-300'
                }`}
              >
                {mstCheck.valid
                  ? `✓ MST hợp lệ (${mstCheck.normalized})`
                  : mstCheck.error}
              </p>
            ) : null}
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Thuế suất VAT (%)
            </span>
            <input
              type="number"
              min={0}
              max={20}
              value={vatRatePct}
              onChange={(e) => setVatRatePct(Number(e.target.value))}
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block sm:col-span-2">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Tên công ty / đơn vị mới
            </span>
            <input
              type="text"
              required={buyerType === BuyerVatType.CORPORATE}
              value={companyName}
              onChange={(e) => setCompanyName(e.target.value)}
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Họ tên người mua
            </span>
            <input
              type="text"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Email nhận hóa đơn mới
            </span>
            <input
              type="email"
              value={invoiceEmail}
              onChange={(e) => setInvoiceEmail(e.target.value)}
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block sm:col-span-2">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Địa chỉ xuất hóa đơn
            </span>
            <input
              type="text"
              value={taxAddress}
              onChange={(e) => setTaxAddress(e.target.value)}
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>
        </div>

        {error ? (
          <p
            role="alert"
            className="mt-4 rounded-xl border border-[#8B2E2E]/40 bg-[#FFF5F4] px-3.5 py-2.5 text-xs text-[#8B2E2E] dark:bg-rose-950/45 dark:text-rose-200"
          >
            {error}
          </p>
        ) : null}

        <div className="mt-5 flex justify-end gap-2 border-t border-[#B08A4A]/20 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
          >
            Hủy
          </button>
          <button
            type="submit"
            disabled={submitting || !mstCheck.valid}
            data-testid="replace-einvoice-submit-btn"
            className="rounded-full bg-[#1C1410] px-6 py-2 text-xs font-semibold uppercase tracking-[0.14em] text-[#EBCF8F] disabled:opacity-45 dark:bg-[#EBCF8F] dark:text-[#1C1410]"
          >
            {submitting ? 'Đang phát hành HĐ thay thế...' : 'Xác nhận Thay thế'}
          </button>
        </div>
      </form>
    </div>
  );
}

// ============================================================================
// 5. Cancel E-Invoice Modal — Mẫu 04/SS-HĐĐT (SUPER_ADMIN / einvoice.manage ONLY)
// ============================================================================

export interface CancelEInvoiceModalProps {
  invoice: EInvoiceDTO | null;
  darkMode?: boolean;
  onClose: () => void;
  onDone: () => Promise<void> | void;
  onNotify: (payload: FinanceNotifyPayload) => void;
}

export function CancelEInvoiceModal({
  invoice,
  darkMode = false,
  onClose,
  onDone,
  onNotify,
}: CancelEInvoiceModalProps) {
  const [reason, setReason] = useState('');
  const [form04ssRef, setForm04ssRef] = useState('');
  const [notifyTaxAuthority, setNotifyTaxAuthority] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!invoice) return;
    setReason('');
    setForm04ssRef(
      `04SS-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${(invoice.invoiceNumber || '00000001').slice(-4)}`,
    );
    setNotifyTaxAuthority(true);
    setError(null);
  }, [invoice]);

  if (!invoice) return null;
  const t = getModalTokens(darkMode);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (reason.trim().length < 3) {
      setError('Vui lòng nhập lý do hủy hóa đơn theo Mẫu 04/SS-HĐĐT.');
      return;
    }
    setSubmitting(true);
    const res = await adminFetch<EInvoiceDTO>(
      `/api/v1/admin/einvoices/${encodeURIComponent(invoice.id)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({
          reason: reason.trim(),
          form04ssRef: form04ssRef.trim() || undefined,
          notifyTaxAuthority,
        }),
      },
    );
    setSubmitting(false);

    if (res.ok) {
      onNotify({
        kind: 'info',
        title: 'HỦY HĐĐT MẪU 04/SS-HĐĐT',
        message: `Đã hủy hóa đơn ${formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)} và ghi nhận thông báo Mẫu 04/SS-HĐĐT bất biến.`,
      });
      await onDone();
      onClose();
    } else {
      setError(
        res.error?.message ||
          `Hủy hóa đơn thất bại. Kiểm tra quyền ${formatRoleLabelVi(Role.SUPER_ADMIN)} (einvoice.manage) & 2FA.`,
      );
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Hủy Hóa đơn Điện tử theo Mẫu 04/SS-HĐĐT"
      data-testid="modal-cancel-einvoice"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/70 p-4 backdrop-blur-xs"
    >
      <form
        onSubmit={handleSubmit}
        className={`w-full max-w-lg rounded-3xl border border-[#8B2E2E]/45 p-6 shadow-2xl ${t.cardCls}`}
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
          <div>
            <p className="ledger-eyebrow text-[#8B2E2E] dark:text-rose-300">
              Mẫu 04/SS-HĐĐT · Thông báo Hóa đơn Điện tử có sai sót
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl">
              Hủy {formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
          >
            Đóng
          </button>
        </div>

        <div className="mt-4 rounded-2xl border border-[#8B2E2E]/35 bg-[#FFF5F4] p-3.5 text-xs text-[#8B2E2E] dark:bg-rose-950/40 dark:text-rose-200">
          Theo Điều 19 NĐ 123/2020/NĐ-CP, bản ghi hóa đơn gốc{' '}
          <strong>không bao giờ bị xóa vật lý</strong>. Hệ thống chỉ chuyển trạng
          thái sang <code>CANCELLED</code>, lưu mã thông báo Mẫu{' '}
          <code>04/SS-HĐĐT</code> và ghi nhận nhật ký bất biến.
        </div>

        <div className="mt-4 space-y-3.5 text-xs">
          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Mã tham chiếu Mẫu 04/SS-HĐĐT
            </span>
            <input
              type="text"
              data-testid="cancel-form04ss-input"
              value={form04ssRef}
              onChange={(e) => setForm04ssRef(e.target.value)}
              placeholder="04SS-20260501-0001"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
            />
          </label>

          <label className="block">
            <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Lý do hủy hóa đơn (Bắt buộc) *
            </span>
            <textarea
              rows={3}
              required
              minLength={3}
              data-testid="cancel-reason-input"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="VD: Phát hiện sai sót trước khi gửi người mua, lập thông báo hủy Mẫu 04/SS-HĐĐT gửi CQT..."
              className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
            />
          </label>

          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={notifyTaxAuthority}
              onChange={(e) => setNotifyTaxAuthority(e.target.checked)}
              className="h-4 w-4 accent-[#8B2E2E]"
            />
            <span className={t.secondaryCls}>
              Gửi thông báo sai sót Mẫu 04/SS-HĐĐT tới Cơ quan Thuế
            </span>
          </label>
        </div>

        {error ? (
          <p
            role="alert"
            className="mt-4 rounded-xl border border-[#8B2E2E]/40 bg-[#FFF5F4] px-3.5 py-2.5 text-xs text-[#8B2E2E] dark:bg-rose-950/45 dark:text-rose-200"
          >
            {error}
          </p>
        ) : null}

        <div className="mt-5 flex justify-end gap-2 border-t border-[#B08A4A]/20 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
          >
            Đóng
          </button>
          <button
            type="submit"
            disabled={submitting}
            data-testid="cancel-einvoice-submit-btn"
            className="rounded-full bg-[#8B2E2E] px-6 py-2 text-xs font-semibold uppercase tracking-[0.14em] text-white disabled:opacity-45"
          >
            {submitting ? 'Đang lập 04/SS-HĐĐT...' : 'Xác nhận Hủy 04/SS-HĐĐT'}
          </button>
        </div>
      </form>
    </div>
  );
}

// ============================================================================
// 6. Audit Logs & xml_sha256 Slide-Over Drawer (einvoice.read — ORDER_STAFF & SUPER_ADMIN)
// ============================================================================

export interface EInvoiceAuditDrawerProps {
  invoice: EInvoiceDTO | null;
  darkMode?: boolean;
  onClose: () => void;
  onDownloadPdf: (invoice: EInvoiceDTO) => Promise<void> | void;
  onDownloadXml: (invoice: EInvoiceDTO) => Promise<void> | void;
}

export function EInvoiceAuditDrawer({
  invoice,
  darkMode = false,
  onClose,
  onDownloadPdf,
  onDownloadXml,
}: EInvoiceAuditDrawerProps) {
  const [logs, setLogs] = useState<EInvoiceAuditLogDTO[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedHash, setCopiedHash] = useState(false);

  useEffect(() => {
    if (!invoice) {
      setLogs([]);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void adminFetch<unknown>(
      `/api/v1/admin/einvoices/${encodeURIComponent(invoice.id)}/audit-logs`,
    ).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setLogs(
          extractList<EInvoiceAuditLogDTO>(res.data, [
            'items',
            'auditLogs',
            'logs',
            'list',
          ]),
        );
      } else {
        setError(
          res.error?.message ||
            'Chưa thể tải nhật ký kiểm toán bất biến (einvoice_audit_logs).',
        );
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [invoice]);

  const logsPag = usePagination(logs, {
    defaultPageSize: 10,
    resetDeps: [invoice?.id],
  });

  if (!invoice) return null;
  const t = getModalTokens(darkMode);
  const statusMeta = EINVOICE_STATUS_META[invoice.status];
  const kindMeta = EINVOICE_KIND_META[invoice.invoiceKind];

  const handleCopySha = async () => {
    if (!invoice.xmlSha256) return;
    try {
      await navigator.clipboard.writeText(invoice.xmlSha256);
      setCopiedHash(true);
      window.setTimeout(() => setCopiedHash(false), 2000);
    } catch {
      // Ignore clipboard failures
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Nhật ký kiểm toán HĐĐT và dấu vân tay SHA-256 XML"
      data-testid="einvoice-audit-drawer"
      className="fixed inset-0 z-50 flex justify-end bg-[#0D0805]/65 backdrop-blur-xs"
    >
      <div
        className={`adm-drawer-enter flex h-full w-full max-w-xl flex-col border-l shadow-2xl ${t.cardCls}`}
      >
        {/* Drawer Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/25 px-6 py-5">
          <div>
            <p className={`ledger-eyebrow ${t.goldTextCls}`}>
              Immutable Tax Ledger · einvoice_audit_logs &amp; xml_sha256
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl">
              {formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)}
            </h3>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <span
                className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                  darkMode ? statusMeta.darkCls : statusMeta.lightCls
                }`}
              >
                {statusMeta.label}
              </span>
              <span
                className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] ${
                  darkMode ? kindMeta.darkCls : kindMeta.lightCls
                }`}
              >
                {kindMeta.label}
              </span>
              <span className={`font-mono text-[10.5px] ${t.mutedCls}`}>
                Đơn: {invoice.orderCode}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
          >
            Đóng
          </button>
        </div>

        {/* Drawer Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5 text-xs">
          {/* Cryptographic Integrity & Document Keys */}
          <div className={`rounded-2xl border p-4 ${t.subCardCls}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${t.goldTextCls}`}>
                Toàn vẹn mật mã XML TT 78 (xml_sha256)
              </p>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={() => void onDownloadPdf(invoice)}
                  className="rounded-full border border-[#B08A4A]/45 px-2.5 py-0.5 font-mono text-[10px] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                >
                  ↓ PDF
                </button>
                <button
                  type="button"
                  onClick={() => void onDownloadXml(invoice)}
                  className="rounded-full border border-[#B08A4A]/45 px-2.5 py-0.5 font-mono text-[10px] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                >
                  ↓ XML
                </button>
                {invoice.xmlSha256 ? (
                  <button
                    type="button"
                    onClick={() => void handleCopySha()}
                    className="rounded-full border border-[#B08A4A]/45 px-2.5 py-0.5 text-[10px]"
                  >
                    {copiedHash ? 'Đã chép SHA-256' : 'Sao chép SHA-256'}
                  </button>
                ) : null}
              </div>
            </div>

            <code
              data-testid="einvoice-audit-xml-sha256"
              className="mt-2 block break-all rounded-xl border border-[#B08A4A]/25 bg-[#140E0A] px-3 py-2 font-mono text-[10.5px] text-[#EBCF8F]"
            >
              {invoice.xmlSha256 || 'Chưa có dấu vân tay SHA-256 (HĐ chưa ký XML)'}
            </code>

            <dl className="mt-3 grid gap-2 font-mono text-[10.5px] sm:grid-cols-2">
              <div>
                <dt className={t.mutedCls}>Mã CQT (MCCQT)</dt>
                <dd className="break-all font-semibold">{invoice.cqtCode || '—'}</dd>
              </div>
              <div>
                <dt className={t.mutedCls}>Mã tra cứu</dt>
                <dd className="font-semibold">{invoice.lookupCode || '—'}</dd>
              </div>
              <div>
                <dt className={t.mutedCls}>Cổng HĐĐT</dt>
                <dd>{EINVOICE_PROVIDER_LABEL[invoice.provider] || invoice.provider}</dd>
              </div>
              <div>
                <dt className={t.mutedCls}>Tổng thanh toán</dt>
                <dd className="font-semibold">{FORMAT_VND(invoice.grandTotalVnd)}</dd>
              </div>
              {invoice.parentInvoiceNumber ? (
                <div className="sm:col-span-2">
                  <dt className={t.mutedCls}>Tham chiếu HĐ gốc (&lt;TTHDLQuan&gt;)</dt>
                  <dd className="font-semibold">
                    {formatInvoiceDisplayNo(
                      invoice.parentSymbol || invoice.symbol,
                      invoice.parentInvoiceNumber,
                    )}
                    {invoice.parentIssuedAt
                      ? ` · Lập ngày ${formatDateTimeVi(invoice.parentIssuedAt)}`
                      : ''}
                  </dd>
                </div>
              ) : null}
              {invoice.form04ssRef ? (
                <div className="sm:col-span-2 text-[#8B2E2E] dark:text-rose-300">
                  <dt>Thông báo sai sót Mẫu 04/SS-HĐĐT</dt>
                  <dd className="font-semibold">{invoice.form04ssRef}</dd>
                </div>
              ) : null}
              {invoice.adjustmentReason ? (
                <div className="sm:col-span-2">
                  <dt className={t.mutedCls}>Lý do điều chỉnh / hủy</dt>
                  <dd className="font-sans">{invoice.adjustmentReason}</dd>
                </div>
              ) : null}
            </dl>
          </div>

          {/* Immutable Timeline */}
          <div>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${t.goldTextCls}`}>
              Dòng thời gian Kiểm toán Bất biến ({logs.length} sự kiện)
            </p>

            {error ? (
              <p className="mt-3 rounded-xl border border-[#8B2E2E]/40 bg-[#FFF5F4] p-3 text-[#8B2E2E] dark:bg-rose-950/40 dark:text-rose-200">
                {error}
              </p>
            ) : loading ? (
              <p className={`mt-4 text-center ${t.mutedCls}`}>
                Đang tải nhật ký einvoice_audit_logs...
              </p>
            ) : logs.length === 0 ? (
              <p className={`mt-4 rounded-2xl border p-5 text-center ${t.subCardCls} ${t.mutedCls}`}>
                Chưa có bản ghi nhật ký kiểm toán cho hóa đơn này.
              </p>
            ) : (
              <>
                <ol className="mt-3 space-y-3 border-l-2 border-[#B08A4A]/35 pl-4">
                  {logsPag.paginatedItems.map((entry) => (
                  <li
                    key={entry.id}
                    className={`relative rounded-2xl border p-3.5 ${t.subCardCls}`}
                  >
                    <span
                      aria-hidden="true"
                      className="absolute -left-[23px] top-4 h-2.5 w-2.5 rounded-full border-2 border-[#B08A4A] bg-[#FBF7EF] dark:bg-[#1A130E]"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="rounded-md bg-[#1C1410] px-2 py-0.5 font-mono text-[10px] font-semibold text-[#EBCF8F]">
                        {entry.action}
                      </span>
                      <span className={`font-mono text-[10px] ${t.mutedCls}`}>
                        {formatDateTimeVi(entry.createdAt)}
                      </span>
                    </div>

                    {entry.fromStatus || entry.toStatus ? (
                      <p className="mt-1.5 font-mono text-[10.5px]">
                        Trạng thái:{' '}
                        <span className={t.mutedCls}>
                          {entry.fromStatus || 'NONE'}
                        </span>{' '}
                        → <strong>{entry.toStatus || '—'}</strong>
                      </p>
                    ) : null}

                    {entry.actorRole || entry.actorId ? (
                      <p className={`mt-0.5 font-mono text-[10px] ${t.mutedCls}`}>
                        Tác nhân: {entry.actorRole || 'SYSTEM'}
                        {entry.actorId ? ` (${entry.actorId.slice(0, 12)})` : ''}
                      </p>
                    ) : null}

                    {entry.note ? (
                      <p className={`mt-1 text-[11px] ${t.secondaryCls}`}>
                        {entry.note}
                      </p>
                    ) : null}

                    {entry.xmlSha256 ? (
                      <p className={`mt-1 break-all font-mono text-[9.5px] ${t.mutedCls}`}>
                        SHA-256: {entry.xmlSha256}
                      </p>
                    ) : null}
                  </li>
                  ))}
                </ol>
                <PaginationBar
                  compact
                  page={logsPag.page}
                  pageSize={logsPag.pageSize}
                  totalItems={logsPag.totalItems}
                  onPageChange={logsPag.setPage}
                  onPageSizeChange={logsPag.setPageSize}
                  pageSizeOptions={logsPag.pageSizeOptions}
                  itemLabel="sự kiện kiểm toán"
                  className="mt-3 rounded-2xl"
                />
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
