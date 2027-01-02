'use client';

import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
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
import {
  AdminModalShell,
  getAdminModalTokens,
  type AdminModalTokens,
} from '../../AdminModalShell';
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

interface BuyerVatDraft {
  buyerType: BuyerVatType;
  taxCode: string;
  companyName: string;
  fullName: string;
  taxAddress: string;
  invoiceEmail: string;
}

const EMPTY_BUYER_VAT_DRAFT: BuyerVatDraft = {
  buyerType: BuyerVatType.CORPORATE,
  taxCode: '',
  companyName: '',
  fullName: '',
  taxAddress: '',
  invoiceEmail: '',
};

function buyerVatDraftFromInvoice(invoice?: EInvoiceDTO | null): BuyerVatDraft {
  if (!invoice) return EMPTY_BUYER_VAT_DRAFT;
  return {
    buyerType: invoice.buyerType ?? BuyerVatType.PERSONAL,
    taxCode: invoice.buyerTaxCode ?? '',
    companyName: invoice.buyerCompanyName ?? '',
    fullName: invoice.buyerFullName ?? '',
    taxAddress: invoice.buyerAddress ?? '',
    invoiceEmail: invoice.buyerEmail ?? '',
  };
}

function buyerVatDraftFromBuyerInfo(info?: BuyerVatInfo | null): BuyerVatDraft {
  if (!info) return EMPTY_BUYER_VAT_DRAFT;
  return {
    buyerType:
      info.buyerType ??
      (info.taxCode || info.companyName
        ? BuyerVatType.CORPORATE
        : BuyerVatType.PERSONAL),
    taxCode: info.taxCode ?? '',
    companyName: info.companyName ?? '',
    fullName: info.fullName ?? '',
    taxAddress: info.taxAddress ?? '',
    invoiceEmail: info.invoiceEmail ?? '',
  };
}

function validateBuyerMst(taxCode: string, buyerType: BuyerVatType) {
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
}

function toBuyerVatInfo(
  draft: BuyerVatDraft,
  normalizedTaxCode: string,
): BuyerVatInfo {
  return {
    buyerType: draft.buyerType,
    taxCode: normalizedTaxCode || null,
    companyName: draft.companyName.trim() || null,
    fullName: draft.fullName.trim() || null,
    taxAddress: draft.taxAddress.trim() || null,
    invoiceEmail: draft.invoiceEmail.trim() || null,
  };
}

function ModalField({
  label,
  goldTextCls,
  span2 = false,
  children,
}: {
  label: ReactNode;
  goldTextCls: string;
  span2?: boolean;
  children: ReactNode;
}) {
  return (
    <label className={`block${span2 ? ' sm:col-span-2' : ''}`}>
      <span className={`text-[10px] uppercase tracking-[0.14em] ${goldTextCls}`}>
        {label}
      </span>
      {children}
    </label>
  );
}

function ValidationHint({
  valid,
  okText,
  errText,
  darkMode,
}: {
  valid: boolean;
  okText: string;
  errText?: string;
  darkMode: boolean;
}) {
  return (
    <p
      className={`mt-1 font-mono text-[10px] ${
        valid
          ? darkMode
            ? 'text-emerald-300'
            : 'text-[#15803D]'
          : 'text-[#C81E1E] dark:text-rose-300'
      }`}
    >
      {valid ? okText : errText}
    </p>
  );
}

function BuyerVatFormFields({
  draft,
  onChange,
  mstCheck,
  darkMode,
  tokens: t,
  variant,
  vatRateField,
}: {
  draft: BuyerVatDraft;
  onChange: (patch: Partial<BuyerVatDraft>) => void;
  mstCheck: { valid: boolean; normalized: string; error?: string };
  darkMode: boolean;
  tokens: AdminModalTokens;
  variant: 'issue' | 'replace';
  vatRateField?: ReactNode;
}) {
  const isCorp = draft.buyerType === BuyerVatType.CORPORATE;
  const isIssue = variant === 'issue';
  const emailField = (
    <ModalField
      label={isIssue ? 'Email nhận HĐĐT (PDF & XML)' : 'Email nhận hóa đơn mới'}
      goldTextCls={t.goldTextCls}
    >
      <input
        type="email"
        value={draft.invoiceEmail}
        onChange={(e) => onChange({ invoiceEmail: e.target.value })}
        placeholder={isIssue ? 'ketoan@doanhnghiep.vn' : undefined}
        className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
      />
    </ModalField>
  );

  return (
    <>
      <div className="sm:col-span-2">
        {isIssue ? (
          <span className={`text-[10px] uppercase tracking-[0.14em] ${t.goldTextCls}`}>
            Đối tượng người mua (NMua)
          </span>
        ) : null}
        <div className={isIssue ? 'mt-1.5 flex gap-2' : 'flex gap-2'}>
          {(
            [
              [
                BuyerVatType.CORPORATE,
                isIssue ? 'Doanh nghiệp / Tổ chức' : 'Doanh nghiệp',
              ],
              [BuyerVatType.PERSONAL, 'Cá nhân'],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              onClick={() => onChange({ buyerType: val })}
              className={`rounded-full px-3.5 py-1.5 text-xs font-medium ${
                draft.buyerType === val
                  ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                  : 'border border-[var(--adm-border-strong)]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <ModalField
        label={
          isIssue
            ? `Mã số thuế người mua ${isCorp ? '*' : '(tùy chọn)'}`
            : `MST mới ${isCorp ? '*' : ''}`
        }
        goldTextCls={t.goldTextCls}
      >
        <input
          type="text"
          required={isCorp}
          value={draft.taxCode}
          onChange={(e) => onChange({ taxCode: e.target.value })}
          placeholder={isIssue ? '0109998888 hoặc 0109998888-001' : undefined}
          className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
        />
        {draft.taxCode.trim() ? (
          <ValidationHint
            valid={mstCheck.valid}
            okText={`✓ MST hợp lệ (${mstCheck.normalized})`}
            errText={mstCheck.error}
            darkMode={darkMode}
          />
        ) : null}
      </ModalField>

      {isIssue ? emailField : vatRateField}

      <ModalField
        label={
          isIssue
            ? `Tên công ty / đơn vị ${isCorp ? '*' : '(tùy chọn)'}`
            : 'Tên công ty / đơn vị mới'
        }
        goldTextCls={t.goldTextCls}
        span2
      >
        <input
          type="text"
          required={isCorp}
          value={draft.companyName}
          onChange={(e) => onChange({ companyName: e.target.value })}
          placeholder={isIssue ? 'CÔNG TY TNHH ...' : undefined}
          className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
        />
      </ModalField>

      <ModalField
        label={isIssue ? 'Họ tên người mua hàng' : 'Họ tên người mua'}
        goldTextCls={t.goldTextCls}
      >
        <input
          type="text"
          value={draft.fullName}
          onChange={(e) => onChange({ fullName: e.target.value })}
          placeholder={isIssue ? 'Nguyễn Minh Anh' : undefined}
          className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
        />
      </ModalField>

      {isIssue ? null : emailField}

      <ModalField
        label="Địa chỉ xuất hóa đơn"
        goldTextCls={t.goldTextCls}
        span2={!isIssue}
      >
        <input
          type="text"
          value={draft.taxAddress}
          onChange={(e) => onChange({ taxAddress: e.target.value })}
          placeholder={isIssue ? 'Số nhà, đường, quận/huyện, tỉnh/TP' : undefined}
          className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
        />
      </ModalField>
    </>
  );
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
    'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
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
  const t = getAdminModalTokens(darkMode);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (!symbolValid) {
      setError('Ký hiệu hóa đơn phải đúng chuẩn TT 78 (ví dụ: 1C26TTR, 1K26TTR).');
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
    <AdminModalShell
      open={open}
      darkMode={darkMode}
      ariaLabel="Tạo dải ký hiệu Hóa đơn Điện tử mới"
      testId="modal-create-einvoice-series"
      eyebrow="Circular 78/2021/TT-BTC · Dải ký hiệu & Cổng HĐĐT"
      title="Tạo dải ký hiệu Hóa đơn Điện tử mới"
      error={error}
      onClose={onClose}
      onSubmit={handleSubmit}
      submitLabel="Tạo dải ký hiệu"
      submittingLabel="Đang khởi tạo..."
      submitting={submitting}
      submitDisabled={!symbolValid || !mstCheck.valid}
      submitTestId="series-submit-btn"
    >
      <div className="mt-4 grid gap-3.5 text-xs sm:grid-cols-2">
        <ModalField label="Ký hiệu mẫu số (KHMSHDon) *" goldTextCls={t.goldTextCls}>
          <input
            type="text"
            required
            value={formCode}
            onChange={(e) => setFormCode(e.target.value)}
            placeholder="1"
            className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
          />
        </ModalField>

        <ModalField label="Ký hiệu HĐĐT (KHHDon) *" goldTextCls={t.goldTextCls}>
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
            <ValidationHint
              valid={symbolValid}
              okText="✓ Ký hiệu hợp chuẩn TT 78"
              errText="✕ Ví dụ hợp lệ: 1C26TTR, 1K26TTR"
              darkMode={darkMode}
            />
          ) : null}
        </ModalField>

        <ModalField label="Nhà cung cấp dịch vụ HĐĐT *" goldTextCls={t.goldTextCls}>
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
        </ModalField>

        <ModalField label="Thuế suất GTGT mặc định (%) *" goldTextCls={t.goldTextCls}>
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
                    ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border-[var(--adm-border-strong)]'
                }`}
              >
                {rate}%
              </button>
            ))}
          </div>
        </ModalField>

        <ModalField label="Tên pháp nhân người bán (NBan) *" goldTextCls={t.goldTextCls} span2>
          <input
            type="text"
            required
            value={sellerLegalName}
            onChange={(e) => setSellerLegalName(e.target.value)}
            className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
          />
        </ModalField>

        <ModalField label="Mã số thuế người bán (MST) *" goldTextCls={t.goldTextCls}>
          <input
            type="text"
            required
            value={sellerTaxCode}
            onChange={(e) => setSellerTaxCode(e.target.value)}
            placeholder="0109998888"
            className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
          />
          {sellerTaxCode.trim() ? (
            <ValidationHint
              valid={mstCheck.valid}
              okText={`✓ MST hợp lệ (${mstCheck.normalized})`}
              errText={mstCheck.error}
              darkMode={darkMode}
            />
          ) : null}
        </ModalField>

        <ModalField label="Số bắt đầu (currentSeq)" goldTextCls={t.goldTextCls}>
          <input
            type="number"
            min={0}
            max={99999998}
            value={startSeq}
            onChange={(e) => setStartSeq(Number(e.target.value))}
            className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
          />
        </ModalField>

        <ModalField label="Địa chỉ đăng ký kinh doanh *" goldTextCls={t.goldTextCls} span2>
          <input
            type="text"
            required
            value={sellerAddress}
            onChange={(e) => setSellerAddress(e.target.value)}
            className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
          />
        </ModalField>

        <ModalField label="Số tờ khai ĐK CQT (01/ĐKTĐ-HĐĐT)" goldTextCls={t.goldTextCls}>
          <input
            type="text"
            value={taxAuthorityRegNo}
            onChange={(e) => setTaxAuthorityRegNo(e.target.value)}
            placeholder="VD: 01DKTD-2026-0001"
            className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
          />
        </ModalField>

        <label className="flex items-center gap-2.5 self-end rounded-xl border border-[var(--adm-border)] px-3 py-2.5">
          <input
            type="checkbox"
            checked={isActive}
            onChange={(e) => setIsActive(e.target.checked)}
            className="h-4 w-4 accent-[var(--adm-text)]"
          />
          <span className={t.secondaryCls}>
            Kích hoạt làm dải ký hiệu phát hành mặc định
          </span>
        </label>
      </div>
    </AdminModalShell>
  );
}

// ============================================================================
// 2. Issue E-Invoice Modal (for existing DRAFT/REQUESTED OR new orderCode)
// ============================================================================

export interface IssueEInvoiceModalProps {
  mode: 'BY_ID' | 'BY_ORDER';
  invoice?: EInvoiceDTO | null;
  initialOrderCode?: string;
  initialBuyerVatInfo?: BuyerVatInfo | null;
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
  initialOrderCode,
  initialBuyerVatInfo,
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
  const [buyer, setBuyer] = useState<BuyerVatDraft>(EMPTY_BUYER_VAT_DRAFT);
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
      setBuyer(buyerVatDraftFromInvoice(invoice));
    } else {
      setOrderCode(initialOrderCode ?? '');
      setSeriesId(activeSeries?.id ?? '');
      setVatRatePct(activeSeries?.defaultVatRatePct ?? 8);
      setBuyer(buyerVatDraftFromBuyerInfo(initialBuyerVatInfo));
    }
    setSendEmailImmediately(true);
    setNote('');
  }, [open, mode, invoice, initialOrderCode, initialBuyerVatInfo, activeSeries]);

  const mstCheck = useMemo(
    () => validateBuyerMst(buyer.taxCode, buyer.buyerType),
    [buyer.taxCode, buyer.buyerType],
  );
  const t = getAdminModalTokens(darkMode);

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
    if (
      buyer.buyerType === BuyerVatType.CORPORATE &&
      buyer.companyName.trim().length < 2
    ) {
      setError('Doanh nghiệp bắt buộc nhập tên công ty trên hóa đơn VAT.');
      return;
    }

    const buyerVatInfo = toBuyerVatInfo(buyer, mstCheck.normalized);
    setSubmitting(true);
    const endpoint =
      mode === 'BY_ID' && invoice
        ? `/api/v1/admin/einvoices/${encodeURIComponent(invoice.id)}/issue`
        : '/api/v1/admin/einvoices/issue-for-order';
    const payload = {
      ...(mode === 'BY_ORDER' ? { orderCode: orderCode.trim() } : {}),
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
    <AdminModalShell
      open={open}
      darkMode={darkMode}
      ariaLabel="Phát hành Hóa đơn Điện tử GTGT"
      testId="modal-issue-einvoice"
      eyebrow="Issue E-Invoice · Cấp số liên tục & Ký số TT 78"
      title={
        mode === 'BY_ID' && invoice
          ? `Phát hành HĐĐT cho đơn ${invoice.orderCode}`
          : 'Phát hành Hóa đơn Điện tử theo mã đơn'
      }
      error={error}
      onClose={onClose}
      onSubmit={handleSubmit}
      submitLabel="Phát hành & Ký số"
      submittingLabel="Đang ký CQT & phát hành..."
      submitting={submitting}
      submitDisabled={!mstCheck.valid}
      submitTestId="issue-einvoice-submit-btn"
    >
      <div className="mt-4 grid gap-3.5 text-xs sm:grid-cols-2">
        {mode === 'BY_ORDER' ? (
          <ModalField label="Mã đơn hàng (orderCode) *" goldTextCls={t.goldTextCls} span2>
            <input
              type="text"
              required
              data-testid="issue-order-code-input"
              value={orderCode}
              onChange={(e) => setOrderCode(e.target.value)}
              placeholder="VD: TX-20260501-0001"
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
            />
          </ModalField>
        ) : null}

        <ModalField label="Dải ký hiệu phát hành" goldTextCls={t.goldTextCls}>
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
        </ModalField>

        <ModalField label="Thuế suất VAT (%)" goldTextCls={t.goldTextCls}>
          <input
            type="number"
            min={0}
            max={20}
            value={vatRatePct}
            onChange={(e) => setVatRatePct(Number(e.target.value))}
            className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
          />
        </ModalField>

        <BuyerVatFormFields
          draft={buyer}
          onChange={(patch) => setBuyer((prev) => ({ ...prev, ...patch }))}
          mstCheck={mstCheck}
          darkMode={darkMode}
          tokens={t}
          variant="issue"
        />

        <ModalField label="Ghi chú phát hành (lưu audit)" goldTextCls={t.goldTextCls} span2>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Phát hành theo yêu cầu khách hàng..."
            className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
          />
        </ModalField>

        <label className="flex items-center gap-2 sm:col-span-2">
          <input
            type="checkbox"
            checked={sendEmailImmediately}
            onChange={(e) => setSendEmailImmediately(e.target.checked)}
            className="h-4 w-4 accent-[var(--adm-text)]"
          />
          <span className={t.secondaryCls}>
            Tự động gửi email kèm PDF &amp; XML tới khách hàng ngay sau khi CQT cấp mã
          </span>
        </label>
      </div>
    </AdminModalShell>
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
  const [direction, setDirection] = useState<'DECREASE' | 'INCREASE'>('DECREASE');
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
  const t = getAdminModalTokens(darkMode);
  const parsedAmount = Math.round(Number(adjustmentAmountVnd) || 0);
  const signedPreview = direction === 'DECREASE' ? -parsedAmount : parsedAmount;
  const displayNo = formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber);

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
          ? `Đã lập HĐ điều chỉnh ${direction === 'DECREASE' ? 'giảm' : 'tăng'} ${formatInvoiceDisplayNo(created.symbol, created.invoiceNumber)} tham chiếu ${displayNo}.`
          : `Đã lập hóa đơn điều chỉnh cho ${displayNo}.`,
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
    <AdminModalShell
      open
      darkMode={darkMode}
      maxWidthClassName="max-w-lg"
      ariaLabel="Lập Hóa đơn Điện tử Điều chỉnh tăng/giảm"
      testId="modal-adjust-einvoice"
      eyebrow="NĐ 123 · Điều chỉnh Hóa đơn Điện tử (<TTHDLQuan> TCHDon=2)"
      title={`Điều chỉnh ${displayNo}`}
      error={error}
      onClose={onClose}
      onSubmit={handleSubmit}
      submitLabel="Lập HĐ Điều chỉnh"
      submittingLabel="Đang phát hành HĐ điều chỉnh..."
      submitting={submitting}
      submitTestId="adjust-einvoice-submit-btn"
    >
      <div className={`mt-4 rounded-2xl border p-3.5 text-xs ${t.subCardCls}`}>
        <p className="font-mono text-[11px]">
          HĐ gốc: <strong>{displayNo}</strong> · Đơn <strong>{invoice.orderCode}</strong>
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
                  ? 'border-[#C81E1E] bg-[#C81E1E] text-white'
                  : 'border-[var(--adm-border-strong)]'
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
                  ? 'border-[#1D4ED8] bg-[#1D4ED8] text-white'
                  : 'border-[var(--adm-border-strong)]'
              }`}
            >
              Điều chỉnh TĂNG (Bổ sung)
            </button>
          </div>
        </div>

        <ModalField label="Giá trị điều chỉnh gồm VAT (VND) *" goldTextCls={t.goldTextCls}>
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
        </ModalField>

        <ModalField label="Lý do điều chỉnh (Bắt buộc) *" goldTextCls={t.goldTextCls}>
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
        </ModalField>

        <ModalField label="Mã RMA liên kết (tùy chọn)" goldTextCls={t.goldTextCls}>
          <input
            type="text"
            value={rmaId}
            onChange={(e) => setRmaId(e.target.value)}
            placeholder="UUID phiếu RMA (nếu điều chỉnh theo RMA)"
            className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
          />
        </ModalField>

        <ModalField label="Ghi chú kiểm toán bổ sung" goldTextCls={t.goldTextCls}>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className={`mt-1 w-full rounded-xl border px-3 py-2 outline-none ${t.inputCls}`}
          />
        </ModalField>
      </div>
    </AdminModalShell>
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
  const [buyer, setBuyer] = useState<BuyerVatDraft>(EMPTY_BUYER_VAT_DRAFT);
  const [vatRatePct, setVatRatePct] = useState(8);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!invoice) return;
    setReason('');
    setBuyer(buyerVatDraftFromInvoice(invoice));
    setVatRatePct(invoice.vatRatePct ?? 8);
    setError(null);
  }, [invoice]);

  const mstCheck = useMemo(
    () => validateBuyerMst(buyer.taxCode, buyer.buyerType),
    [buyer.taxCode, buyer.buyerType],
  );

  if (!invoice) return null;
  const t = getAdminModalTokens(darkMode);
  const displayNo = formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber);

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
          buyerVatInfo: toBuyerVatInfo(buyer, mstCheck.normalized),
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
          ? `Đã lập HĐ thay thế ${formatInvoiceDisplayNo(created.symbol, created.invoiceNumber)} thay thế cho ${displayNo}.`
          : `Đã lập hóa đơn thay thế cho ${displayNo}.`,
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
    <AdminModalShell
      open
      darkMode={darkMode}
      ariaLabel="Lập Hóa đơn Điện tử Thay thế"
      testId="modal-replace-einvoice"
      eyebrow="NĐ 123 · Hóa đơn Thay thế (<TTHDLQuan> TCHDon=1)"
      title={`Thay thế ${displayNo}`}
      error={error}
      onClose={onClose}
      onSubmit={handleSubmit}
      submitLabel="Xác nhận Thay thế"
      submittingLabel="Đang phát hành HĐ thay thế..."
      submitting={submitting}
      submitDisabled={!mstCheck.valid}
      submitTestId="replace-einvoice-submit-btn"
    >
      <div className="mt-4 grid gap-3.5 text-xs sm:grid-cols-2">
        <ModalField label="Lý do lập hóa đơn thay thế *" goldTextCls={t.goldTextCls} span2>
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
        </ModalField>

        <BuyerVatFormFields
          draft={buyer}
          onChange={(patch) => setBuyer((prev) => ({ ...prev, ...patch }))}
          mstCheck={mstCheck}
          darkMode={darkMode}
          tokens={t}
          variant="replace"
          vatRateField={
            <ModalField label="Thuế suất VAT (%)" goldTextCls={t.goldTextCls}>
              <input
                type="number"
                min={0}
                max={20}
                value={vatRatePct}
                onChange={(e) => setVatRatePct(Number(e.target.value))}
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
              />
            </ModalField>
          }
        />
      </div>
    </AdminModalShell>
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
  const t = getAdminModalTokens(darkMode);
  const displayNo = formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber);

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
        message: `Đã hủy hóa đơn ${displayNo} và ghi nhận thông báo Mẫu 04/SS-HĐĐT bất biến.`,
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
    <AdminModalShell
      open
      darkMode={darkMode}
      maxWidthClassName="max-w-lg"
      panelClassName="border-[#C81E1E]/35"
      ariaLabel="Hủy Hóa đơn Điện tử theo Mẫu 04/SS-HĐĐT"
      testId="modal-cancel-einvoice"
      eyebrow="Mẫu 04/SS-HĐĐT · Thông báo Hóa đơn Điện tử có sai sót"
      eyebrowClassName="text-[#C81E1E] dark:text-rose-300"
      title={`Hủy ${displayNo}`}
      error={error}
      onClose={onClose}
      onSubmit={handleSubmit}
      cancelLabel="Đóng"
      submitLabel="Xác nhận Hủy 04/SS-HĐĐT"
      submittingLabel="Đang lập 04/SS-HĐĐT..."
      submitting={submitting}
      submitTestId="cancel-einvoice-submit-btn"
      submitClassName="bg-[#C81E1E] text-white"
    >
      <div className="mt-4 rounded-2xl border border-[#C81E1E]/35 bg-[#FEF2F2] p-3.5 text-xs text-[#C81E1E] dark:bg-rose-950/40 dark:text-rose-200">
        Theo Điều 19 NĐ 123/2020/NĐ-CP, bản ghi hóa đơn gốc{' '}
        <strong>không bao giờ bị xóa vật lý</strong>. Hệ thống chỉ chuyển trạng
        thái sang <code>CANCELLED</code>, lưu mã thông báo Mẫu{' '}
        <code>04/SS-HĐĐT</code> và ghi nhận nhật ký bất biến.
      </div>

      <div className="mt-4 space-y-3.5 text-xs">
        <ModalField label="Mã tham chiếu Mẫu 04/SS-HĐĐT" goldTextCls={t.goldTextCls}>
          <input
            type="text"
            data-testid="cancel-form04ss-input"
            value={form04ssRef}
            onChange={(e) => setForm04ssRef(e.target.value)}
            placeholder="04SS-20260501-0001"
            className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono outline-none ${t.inputCls}`}
          />
        </ModalField>

        <ModalField label="Lý do hủy hóa đơn (Bắt buộc) *" goldTextCls={t.goldTextCls}>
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
        </ModalField>

        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={notifyTaxAuthority}
            onChange={(e) => setNotifyTaxAuthority(e.target.checked)}
            className="h-4 w-4 accent-[#C81E1E]"
          />
          <span className={t.secondaryCls}>
            Gửi thông báo sai sót Mẫu 04/SS-HĐĐT tới Cơ quan Thuế
          </span>
        </label>
      </div>
    </AdminModalShell>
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
  const t = getAdminModalTokens(darkMode);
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
    <AdminModalShell
      open
      layout="drawer"
      darkMode={darkMode}
      maxWidthClassName="max-w-xl"
      ariaLabel="Nhật ký kiểm toán HĐĐT và dấu vân tay SHA-256 XML"
      testId="einvoice-audit-drawer"
      eyebrow=""
      title={formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)}
      headerExtra={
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
      }
      onClose={onClose}
    >
      <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5 text-xs">
        <div className={`rounded-2xl border p-4 ${t.subCardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${t.goldTextCls}`}>
              Toàn vẹn mật mã XML TT 78 (xml_sha256)
            </p>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => void onDownloadPdf(invoice)}
                className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 font-mono text-[10px] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
              >
                ↓ PDF
              </button>
              <button
                type="button"
                onClick={() => void onDownloadXml(invoice)}
                className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 font-mono text-[10px] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
              >
                ↓ XML
              </button>
              {invoice.xmlSha256 ? (
                <button
                  type="button"
                  onClick={() => void handleCopySha()}
                  className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10px]"
                >
                  {copiedHash ? 'Đã chép SHA-256' : 'Sao chép SHA-256'}
                </button>
              ) : null}
            </div>
          </div>

          <code
            data-testid="einvoice-audit-xml-sha256"
            className="mt-2 block break-all rounded-lg border border-[var(--adm-border-strong)] bg-[#111214] px-3 py-2 font-mono text-[10.5px] text-zinc-100"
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
              <div className="sm:col-span-2 text-[#C81E1E] dark:text-rose-300">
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

        <div>
          <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${t.goldTextCls}`}>
            Dòng thời gian Kiểm toán Bất biến ({logs.length} sự kiện)
          </p>

          {error ? (
            <p className="mt-3 rounded-xl border border-[#C81E1E]/35 bg-[#FEF2F2] p-3 text-[#C81E1E] dark:bg-rose-950/40 dark:text-rose-200">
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
              <ol className="mt-3 space-y-3 border-l-2 border-[var(--adm-border-strong)] pl-4">
                {logsPag.paginatedItems.map((entry) => (
                  <li
                    key={entry.id}
                    className={`relative rounded-2xl border p-3.5 ${t.subCardCls}`}
                  >
                    <span
                      aria-hidden="true"
                      className="absolute -left-[23px] top-4 h-2.5 w-2.5 rounded-full border-2 border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] "
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="rounded-md bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--adm-surface)]">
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
    </AdminModalShell>
  );
}
