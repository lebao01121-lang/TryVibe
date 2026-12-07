'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BuyerVatType,
  EInvoiceKind,
  EInvoiceStatus,
  Permission,
  ReceiptType,
  Role,
  SupplierInvoiceDocType,
  hasPermission,
  numberToVietnameseDongWords,
  type EInvoiceDTO,
  type EInvoiceSeriesDTO,
  type PaymentReceiptDTO,
  type SupplierInvoiceDTO,
} from '@atelier/contracts';
import { AnimatedTelemetryNumber } from '@atelier/motion-kit';
import {
  adminFetch,
  adminFetchBlob,
  buildQueryString,
  extractList,
  extractPaginatedList,
  triggerBlobDownload,
  type PaginationMeta,
} from '@/lib/api-client';
import { PaginationBar } from '../../PaginationBar';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  AdjustEInvoiceModal,
  CancelEInvoiceModal,
  CreateEInvoiceSeriesModal,
  EInvoiceAuditDrawer,
  IssueEInvoiceModal,
  ReplaceEInvoiceModal,
} from './EInvoiceActionModals';
import {
  EINVOICE_KIND_META,
  EINVOICE_PROVIDER_LABEL,
  EINVOICE_STATUS_META,
  FORMAT_VND,
  RECEIPT_TYPE_META,
  buildPublicReceiptVerifyUrl,
  formatDateTimeVi,
  formatInvoiceDisplayNo,
  type FinanceNotifyPayload,
} from './einvoice-utils';

export interface EInvoiceFinancePanelProps {
  roles: readonly Role[];
  darkMode?: boolean;
  onNotify?: (payload: FinanceNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

export function EInvoiceFinancePanel({
  roles,
  darkMode = false,
  onNotify,
  onRefreshOverview,
}: EInvoiceFinancePanelProps) {
  const canReadEInvoice = useMemo(
    () =>
      roles.includes(Role.SUPER_ADMIN) ||
      hasPermission(roles, Permission.EINVOICE_READ),
    [roles],
  );
  const canManageEInvoice = useMemo(
    () =>
      roles.includes(Role.SUPER_ADMIN) ||
      hasPermission(roles, Permission.EINVOICE_MANAGE),
    [roles],
  );

  const notify = useCallback(
    (payload: FinanceNotifyPayload) => {
      if (onNotify) onNotify(payload);
      else emitPortalToast(payload);
    },
    [onNotify],
  );

  // Series state
  const [seriesList, setSeriesList] = useState<EInvoiceSeriesDTO[]>([]);
  const [seriesLoading, setSeriesLoading] = useState(true);
  const [seriesError, setSeriesError] = useState<string | null>(null);
  const [showCreateSeriesModal, setShowCreateSeriesModal] = useState(false);

  // Receipts state
  const [receipts, setReceipts] = useState<PaymentReceiptDTO[]>([]);
  const [receiptPagination, setReceiptPagination] = useState<PaginationMeta>({
    page: 1,
    limit: 15,
    total: 0,
    totalPages: 1,
  });
  const [receiptsLoading, setReceiptsLoading] = useState(true);
  const [receiptsError, setReceiptsError] = useState<string | null>(null);
  const [receiptSearch, setReceiptSearch] = useState('');
  const [receiptTypeFilter, setReceiptTypeFilter] = useState<
    'ALL' | ReceiptType
  >('ALL');
  const [receiptDateFrom, setReceiptDateFrom] = useState('');
  const [receiptDateTo, setReceiptDateTo] = useState('');
  const [receiptPage, setReceiptPage] = useState(1);
  const [receiptLimit, setReceiptLimit] = useState(15);

  // E-Invoices state
  const [einvoices, setEinvoices] = useState<EInvoiceDTO[]>([]);
  const [einvoicePagination, setEinvoicePagination] = useState<PaginationMeta>({
    page: 1,
    limit: 15,
    total: 0,
    totalPages: 1,
  });
  const [einvoicesLoading, setEinvoicesLoading] = useState(true);
  const [einvoicesError, setEinvoicesError] = useState<string | null>(null);
  const [invStatusFilter, setInvStatusFilter] = useState<
    'ALL' | EInvoiceStatus
  >('ALL');
  const [invKindFilter, setInvKindFilter] = useState<'ALL' | EInvoiceKind>(
    'ALL',
  );
  const [invOrderSearch, setInvOrderSearch] = useState('');
  const [invMstSearch, setInvMstSearch] = useState('');
  const [invDateFrom, setInvDateFrom] = useState('');
  const [invDateTo, setInvDateTo] = useState('');
  const [invPage, setInvPage] = useState(1);
  const [invLimit, setInvLimit] = useState(15);

  // Busy actions & modals
  const [supplierInputInvoices, setSupplierInputInvoices] = useState<SupplierInvoiceDTO[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [exportFormat, setExportFormat] = useState<'json' | 'xml'>('json');
  const [showIssueByOrderModal, setShowIssueByOrderModal] = useState(false);
  const [issueTarget, setIssueTarget] = useState<EInvoiceDTO | null>(null);
  const [adjustTarget, setAdjustTarget] = useState<EInvoiceDTO | null>(null);
  const [replaceTarget, setReplaceTarget] = useState<EInvoiceDTO | null>(null);
  const [cancelTarget, setCancelTarget] = useState<EInvoiceDTO | null>(null);
  const [auditTarget, setAuditTarget] = useState<EInvoiceDTO | null>(null);

  const loadSeries = useCallback(async () => {
    if (!canReadEInvoice) return;
    setSeriesLoading(true);
    setSeriesError(null);
    const res = await adminFetch<unknown>('/api/v1/admin/einvoices/series');
    if (res.ok) {
      setSeriesList(
        extractList<EInvoiceSeriesDTO>(res.data, ['items', 'series', 'list']),
      );
    } else {
      setSeriesError(
        res.error?.message ||
          'Chưa thể tải cấu hình dải ký hiệu HĐĐT từ payment-promo (:4007).',
      );
    }
    setSeriesLoading(false);
  }, [canReadEInvoice]);

  const loadReceipts = useCallback(async () => {
    if (!canReadEInvoice) return;
    setReceiptsLoading(true);
    setReceiptsError(null);
    const qs = buildQueryString({
      page: receiptPage,
      limit: receiptLimit,
      q: receiptSearch.trim() || undefined,
      receiptType: receiptTypeFilter !== 'ALL' ? receiptTypeFilter : undefined,
      dateFrom: receiptDateFrom || undefined,
      dateTo: receiptDateTo || undefined,
    });
    const res = await adminFetch<unknown>(`/api/v1/admin/receipts${qs}`);
    if (res.ok) {
      const parsed = extractPaginatedList<PaymentReceiptDTO>(
        res.data,
        ['items', 'receipts', 'list'],
        receiptLimit,
      );
      if (Array.isArray(res.data) && parsed.items.length > receiptLimit) {
        const totalPages = Math.max(
          1,
          Math.ceil(parsed.items.length / receiptLimit),
        );
        const safePage = Math.min(receiptPage, totalPages);
        const start = (safePage - 1) * receiptLimit;
        setReceipts(parsed.items.slice(start, start + receiptLimit));
        setReceiptPagination({
          page: safePage,
          limit: receiptLimit,
          total: parsed.items.length,
          totalPages,
        });
      } else {
        setReceipts(parsed.items);
        setReceiptPagination(parsed.pagination);
      }
    } else {
      setReceiptsError(
        res.error?.message ||
          'Chưa thể tải danh sách Biên lai Mua hàng từ payment-promo (:4007).',
      );
    }
    setReceiptsLoading(false);
  }, [
    canReadEInvoice,
    receiptPage,
    receiptLimit,
    receiptSearch,
    receiptTypeFilter,
    receiptDateFrom,
    receiptDateTo,
  ]);

  const loadEInvoices = useCallback(async () => {
    if (!canReadEInvoice) return;
    setEinvoicesLoading(true);
    setEinvoicesError(null);
    const qs = buildQueryString({
      page: invPage,
      limit: invLimit,
      status: invStatusFilter !== 'ALL' ? invStatusFilter : undefined,
      invoiceKind: invKindFilter !== 'ALL' ? invKindFilter : undefined,
      orderCode: invOrderSearch.trim() || undefined,
      buyerTaxCode: invMstSearch.trim() || undefined,
      dateFrom: invDateFrom || undefined,
      dateTo: invDateTo || undefined,
    });
    const res = await adminFetch<unknown>(`/api/v1/admin/einvoices${qs}`);
    if (res.ok) {
      const parsed = extractPaginatedList<EInvoiceDTO>(
        res.data,
        ['items', 'einvoices', 'invoices', 'list'],
        invLimit,
      );
      if (Array.isArray(res.data) && parsed.items.length > invLimit) {
        const totalPages = Math.max(
          1,
          Math.ceil(parsed.items.length / invLimit),
        );
        const safePage = Math.min(invPage, totalPages);
        const start = (safePage - 1) * invLimit;
        setEinvoices(parsed.items.slice(start, start + invLimit));
        setEinvoicePagination({
          page: safePage,
          limit: invLimit,
          total: parsed.items.length,
          totalPages,
        });
      } else {
        setEinvoices(parsed.items);
        setEinvoicePagination(parsed.pagination);
      }
    } else {
      setEinvoicesError(
        res.error?.message ||
          'Chưa thể tải danh sách Hóa đơn Điện tử từ payment-promo (:4007).',
      );
    }
    setEinvoicesLoading(false);
  }, [
    canReadEInvoice,
    invPage,
    invLimit,
    invStatusFilter,
    invKindFilter,
    invOrderSearch,
    invMstSearch,
    invDateFrom,
    invDateTo,
  ]);

  const loadSupplierInputInvoices = useCallback(async () => {
    if (!canReadEInvoice) return;
    const res = await adminFetch<unknown>('/api/v1/admin/procurement/invoices');
    if (res.ok) {
      setSupplierInputInvoices(
        extractList<SupplierInvoiceDTO>(res.data, ['items', 'invoices', 'list']),
      );
    }
  }, [canReadEInvoice]);

  const refreshAll = useCallback(async () => {
    await Promise.all([
      loadSeries(),
      loadReceipts(),
      loadEInvoices(),
      loadSupplierInputInvoices(),
    ]);
    onRefreshOverview?.();
  }, [loadSeries, loadReceipts, loadEInvoices, loadSupplierInputInvoices, onRefreshOverview]);

  useEffect(() => {
    void loadSupplierInputInvoices();
  }, [loadSupplierInputInvoices]);

  useEffect(() => {
    void loadSeries();
  }, [loadSeries]);

  useEffect(() => {
    void loadReceipts();
  }, [loadReceipts]);

  useEffect(() => {
    void loadEInvoices();
  }, [loadEInvoices]);

  const handleDownloadReceiptPdf = async (receipt: PaymentReceiptDTO) => {
    setBusyKey(`receipt-pdf-${receipt.id}`);
    const res = await adminFetchBlob(
      `/api/v1/admin/receipts/${encodeURIComponent(receipt.id)}/pdf`,
    );
    setBusyKey(null);
    if (res.ok && res.data) {
      triggerBlobDownload(res.data, `${receipt.receiptNumber}.pdf`);
      notify({
        kind: 'success',
        title: 'TẢI BIÊN LAI PDF',
        message: `Đã tải biên lai ${receipt.receiptNumber} kèm mã QR xác thực HMAC.`,
      });
    } else {
      notify({
        kind: 'error',
        title: 'LỖI TẢI BIÊN LAI PDF',
        message: res.error?.message || 'Không thể tải tệp PDF biên lai.',
      });
    }
  };

  const handleDownloadEInvoicePdf = async (invoice: EInvoiceDTO) => {
    setBusyKey(`inv-pdf-${invoice.id}`);
    const res = await adminFetchBlob(
      `/api/v1/admin/einvoices/${encodeURIComponent(invoice.id)}/pdf`,
    );
    setBusyKey(null);
    if (res.ok && res.data) {
      const fileStem = formatInvoiceDisplayNo(
        invoice.symbol,
        invoice.invoiceNumber,
      ).replace(/[^A-Za-z0-9_-]/g, '_');
      triggerBlobDownload(res.data, `HDDT-${fileStem}.pdf`);
      notify({
        kind: 'success',
        title: 'TẢI HĐĐT PDF',
        message: `Đã tải bản thể hiện PDF hóa đơn ${formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)}.`,
      });
    } else {
      notify({
        kind: 'error',
        title: 'LỖI TẢI HĐĐT PDF',
        message:
          res.error?.message ||
          'Chưa thể tải PDF hóa đơn điện tử (kiểm tra trạng thái đã phát hành).',
      });
    }
  };

  const handleDownloadEInvoiceXml = async (invoice: EInvoiceDTO) => {
    setBusyKey(`inv-xml-${invoice.id}`);
    const res = await adminFetchBlob(
      `/api/v1/admin/einvoices/${encodeURIComponent(invoice.id)}/xml`,
      {
        headers: { Accept: 'application/xml, text/xml, */*' },
      },
    );
    setBusyKey(null);
    if (res.ok && res.data) {
      const fileStem = formatInvoiceDisplayNo(
        invoice.symbol,
        invoice.invoiceNumber,
      ).replace(/[^A-Za-z0-9_-]/g, '_');
      triggerBlobDownload(res.data, `HDDT-${fileStem}.xml`);
      notify({
        kind: 'success',
        title: 'TẢI XML TT 78',
        message: `Đã tải tệp XML chuẩn TT 78 cho hóa đơn ${formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)}.`,
      });
    } else {
      notify({
        kind: 'error',
        title: 'LỖI TẢI XML TT 78',
        message:
          res.error?.message || 'Chưa thể tải tệp XML gốc cho hóa đơn này.',
      });
    }
  };

  const handleResendEmail = async (invoice: EInvoiceDTO) => {
    setBusyKey(`inv-resend-${invoice.id}`);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/einvoices/${encodeURIComponent(invoice.id)}/resend`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
    setBusyKey(null);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'GỬI LẠI EMAIL HĐĐT',
        message: `Đã gửi lại email PDF & XML hóa đơn ${formatInvoiceDisplayNo(invoice.symbol, invoice.invoiceNumber)} tới ${invoice.buyerEmail || 'khách hàng'}.`,
      });
      await loadEInvoices();
    } else {
      notify({
        kind: 'error',
        title: 'LỖI GỬI LẠI EMAIL',
        message:
          res.error?.message ||
          'Không thể gửi lại email hóa đơn điện tử lúc này.',
      });
    }
  };

  const handleExportTaxPackage = async (format: 'json' | 'xml') => {
    setBusyKey(`export-${format}`);
    const qs = buildQueryString({
      format,
      status: invStatusFilter !== 'ALL' ? invStatusFilter : undefined,
      invoiceKind: invKindFilter !== 'ALL' ? invKindFilter : undefined,
      orderCode: invOrderSearch.trim() || undefined,
      buyerTaxCode: invMstSearch.trim() || undefined,
      dateFrom: invDateFrom || undefined,
      dateTo: invDateTo || undefined,
    });
    const res = await adminFetchBlob(`/api/v1/admin/einvoices/export${qs}`, {
      headers: {
        Accept:
          format === 'xml'
            ? 'application/xml, text/xml, */*'
            : 'application/json, */*',
      },
    });
    setBusyKey(null);

    if (res.ok && res.data) {
      const ymd = new Date().toISOString().slice(0, 10);
      triggerBlobDownload(
        res.data,
        `ke-khai-thue-hddt-${ymd}.${format === 'xml' ? 'xml' : 'json'}`,
      );
      notify({
        kind: 'success',
        title: 'XUẤT GÓI KÊ KHAI THUẾ',
        message: `Đã tải gói kê khai hóa đơn điện tử định dạng ${format.toUpperCase()}.`,
      });
    } else {
      notify({
        kind: 'error',
        title: 'LỖI XUẤT GÓI KÊ KHAI',
        message:
          res.error?.message || 'Chưa thể xuất gói kê khai thuế (XML/JSON).',
      });
    }
  };

  const handleExportCombinedTaxRegister = async () => {
    setBusyKey('export-combined-vat');
    const qs = buildQueryString({
      format: 'json',
      status: invStatusFilter !== 'ALL' ? invStatusFilter : undefined,
      invoiceKind: invKindFilter !== 'ALL' ? invKindFilter : undefined,
      orderCode: invOrderSearch.trim() || undefined,
      buyerTaxCode: invMstSearch.trim() || undefined,
      dateFrom: invDateFrom || undefined,
      dateTo: invDateTo || undefined,
    });
    const [outRes, inRes] = await Promise.all([
      adminFetch<unknown>(`/api/v1/admin/einvoices/export${qs}`),
      adminFetch<unknown>('/api/v1/admin/procurement/invoices'),
    ]);
    setBusyKey(null);

    if (!outRes.ok) {
      notify({
        kind: 'error',
        title: 'LỖI XUẤT BẢNG KÊ ĐẦU RA + ĐẦU VÀO',
        message: outRes.error?.message || 'Không thể tải dữ liệu hóa đơn đầu ra.',
      });
      return;
    }

    const inputAll = inRes.ok
      ? extractList<SupplierInvoiceDTO>(inRes.data, ['items', 'invoices', 'list'])
      : supplierInputInvoices;
    const filteredInput = inputAll.filter((inv) => {
      const dt = (inv.invoiceDate || inv.createdAt || '').slice(0, 10);
      if (invDateFrom && dt && dt < invDateFrom) return false;
      if (invDateTo && dt && dt > invDateTo) return false;
      return true;
    });
    const inputVatInvoices = filteredInput.filter(
      (inv) => inv.docType !== SupplierInvoiceDocType.INTERNAL_STATEMENT,
    );
    const householdStatements = filteredInput.filter(
      (inv) => inv.docType === SupplierInvoiceDocType.INTERNAL_STATEMENT,
    );

    const outPayload =
      outRes.data && typeof outRes.data === 'object'
        ? (outRes.data as Record<string, unknown>)
        : { invoices: einvoices };
    const outputList = Array.isArray(outPayload.invoices)
      ? (outPayload.invoices as Array<{ vatAmountVnd?: number; grandTotalVnd?: number }>)
      : einvoices;

    const outputVatVnd = outputList.reduce(
      (acc, inv) => acc + (Number(inv.vatAmountVnd ?? 0) || 0),
      0,
    );
    const inputDeductibleVatVnd = inputVatInvoices.reduce(
      (acc, inv) => acc + (Number(inv.vatAmountVnd ?? 0) || 0),
      0,
    );
    const netVatPayableVnd = outputVatVnd - inputDeductibleVatVnd;

    const combinedRegister = {
      schemaVersion: 'TRYVIBE_VN_VAT_REGISTER_V9',
      generatedAt: new Date().toISOString(),
      periodFilter: {
        dateFrom: invDateFrom || null,
        dateTo: invDateTo || null,
      },
      vatSummary: {
        outputInvoiceCount: outputList.length,
        outputVatVnd,
        inputVatInvoiceCount: inputVatInvoices.length,
        inputDeductibleVatVnd,
        householdStatementCount: householdStatements.length,
        householdStatementTotalVnd: householdStatements.reduce(
          (acc, s) => acc + (Number(s.totalAmountVnd ?? 0) || 0),
          0,
        ),
        netVatPayableVnd,
      },
      outputEinvoices: outPayload,
      inputSupplierVatInvoices: inputVatInvoices,
      householdInternalStatements: householdStatements,
    };

    const ymd = new Date().toISOString().slice(0, 10);
    const blob = new Blob([JSON.stringify(combinedRegister, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    triggerBlobDownload(blob, `bang-ke-thue-gtgt-dau-ra-dau-vao-${ymd}.json`);
    notify({
      kind: 'success',
      title: 'XUẤT BẢNG KÊ THUẾ GTGT ĐẦU RA + ĐẦU VÀO',
      message: `Đầu ra: ${FORMAT_VND(outputVatVnd)} · Đầu vào khấu trừ: ${FORMAT_VND(inputDeductibleVatVnd)} · Phải nộp ròng: ${FORMAT_VND(netVatPayableVnd)}.`,
    });
  };

  const activeSeries = useMemo(
    () => seriesList.find((s) => s.isActive) ?? seriesList[0] ?? null,
    [seriesList],
  );

  const inputVatStats = useMemo(() => {
    const vatInvoices = supplierInputInvoices.filter(
      (i) => i.docType !== SupplierInvoiceDocType.INTERNAL_STATEMENT,
    );
    const deductibleVatVnd = vatInvoices.reduce(
      (acc, i) => acc + (Number(i.vatAmountVnd ?? 0) || 0),
      0,
    );
    const outputVatOnPageVnd = einvoices.reduce(
      (acc, e) => acc + (Number(e.vatAmountVnd ?? 0) || 0),
      0,
    );
    return {
      vatInvoiceCount: vatInvoices.length,
      deductibleVatVnd,
      netVatPreviewVnd: outputVatOnPageVnd - deductibleVatVnd,
    };
  }, [supplierInputInvoices, einvoices]);

  const signedCount = useMemo(
    () =>
      einvoices.filter(
        (e) =>
          e.status === EInvoiceStatus.CQT_SIGNED ||
          e.status === EInvoiceStatus.SENT_TO_BUYER,
      ).length,
    [einvoices],
  );

  // Theme tokens matching PaymentLedgerTab Luxury Atelier palette
  const cardCls = darkMode
    ? 'border-[#B08A4A]/30 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FFFDF9] text-[#1C1410]';
  const subCardCls = darkMode
    ? 'border-[#B08A4A]/25 bg-[#231912] text-[#FBF7EF]'
    : 'border-[#B08A4A]/20 bg-[#FBF7EF] text-[#1C1410]';
  const mutedCls = darkMode ? 'text-[#B4A391]' : 'text-[#7A6A5B]';
  const secondaryCls = darkMode ? 'text-[#DFD2C2]' : 'text-[#5C4B41]';
  const goldTextCls = darkMode ? 'text-[#EBCF8F]' : 'text-[#8A672C]';
  const inputCls = darkMode
    ? 'border-[#B08A4A]/35 bg-[#140E0A] text-[#FBF7EF] placeholder:text-[#8E7D6B] focus:border-[#EBCF8F]'
    : 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#1C1410] placeholder:text-[#7A6A5B] focus:border-[#1C1410]';
  const tableHeadCls = darkMode
    ? 'border-b border-[#B08A4A]/25 bg-[#241A13] text-[#EBCF8F]'
    : 'border-b border-[#B08A4A]/20 bg-[#F4EBDA]/75 text-[#8A672C]';
  const rowHoverCls = darkMode ? 'hover:bg-[#251B14]' : 'hover:bg-[#FBF7EF]/85';

  if (!canReadEInvoice) {
    return (
      <section className={`rounded-3xl border p-6 text-xs ${cardCls}`}>
        <p className={`ledger-eyebrow ${goldTextCls}`}>RBAC · Zero-Trust Tax Guard</p>
        <h3 className="font-editorial mt-1 text-2xl">
          Không có quyền truy cập Biên lai &amp; Hóa đơn Điện tử
        </h3>
        <p className={`mt-1 ${mutedCls}`}>
          Tài khoản cần quyền <code>einvoice.read</code> hoặc{' '}
          <code>einvoice.manage</code> để xem và tải chứng từ thuế.
        </p>
      </section>
    );
  }

  return (
    <div data-testid="einvoice-finance-panel" className="space-y-6">
      {/* Top Tax Summary & RBAC Mode Banner */}
      <section className={`rounded-3xl border p-6 ${cardCls}`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                NĐ 123/2020/NĐ-CP · Thông tư 78/2021/TT-BTC · Biên lai QR HMAC
              </p>
              <span
                data-testid="einvoice-rbac-mode-badge"
                className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                  canManageEInvoice
                    ? darkMode
                      ? 'border-emerald-500/45 bg-emerald-950/55 text-emerald-300'
                      : 'border-[#2E6B47]/40 bg-[#EBF9F1] text-[#1E4B32]'
                    : darkMode
                      ? 'border-amber-500/45 bg-amber-950/50 text-amber-300'
                      : 'border-[#D9822B]/40 bg-[#FFF6E5] text-[#9A5B13]'
                }`}
              >
                {canManageEInvoice
                  ? 'einvoice.manage · Toàn quyền quản trị HĐĐT'
                  : 'einvoice.read · Chỉ đọc, tải PDF/XML, gửi email & Audit'}
              </span>
            </div>
            <h3 className="font-editorial mt-1 text-2xl font-normal tracking-tight">
              Trung tâm Biên lai Mua hàng &amp; Hóa đơn Điện tử GTGT
            </h3>
            <p className={`mt-0.5 text-xs ${mutedCls}`}>
              Quản trị dải ký hiệu liên tục chống nhảy số, biên lai điện tử kèm mã QR
              xác thực HMAC-SHA256 và hóa đơn GTGT chuẩn XML Thông tư 78 bất biến.
            </p>
          </div>

          <button
            type="button"
            onClick={() => void refreshAll()}
            className={`rounded-full border px-4 py-2 text-xs font-medium ${
              darkMode
                ? 'border-[#B08A4A]/45 bg-[#231912] text-[#EBCF8F]'
                : 'border-[#B08A4A]/45 bg-[#FBF7EF] text-[#1C1410] hover:bg-[#F4EBDA]'
            }`}
          >
            Làm mới chứng từ thuế
          </button>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Dải ký hiệu đang hoạt động
            </p>
            <p className="adm-tabular mt-1.5 font-mono text-xl font-semibold">
              {activeSeries ? activeSeries.symbol : '—'}
            </p>
            <p className={`mt-1 font-mono text-[11px] ${secondaryCls}`}>
              {activeSeries
                ? `Số hiện tại: ${String(activeSeries.currentSeq).padStart(8, '0')} · VAT ${activeSeries.defaultVatRatePct}%`
                : 'Chưa có dải ký hiệu active'}
            </p>
          </div>

          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Tổng Biên lai (BL)
            </p>
            <p className="adm-tabular mt-1.5 font-mono text-2xl font-semibold">
              <AnimatedTelemetryNumber value={receiptPagination.total} />
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              Thanh toán · Thu hộ COD · Hoàn tiền
            </p>
          </div>

          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Tổng Hóa đơn Điện tử
            </p>
            <p className={`adm-tabular mt-1.5 font-mono text-2xl font-semibold ${goldTextCls}`}>
              <AnimatedTelemetryNumber value={einvoicePagination.total} />
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              Gốc · Điều chỉnh tăng/giảm · Thay thế
            </p>
          </div>

          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Đã cấp mã CQT (trên trang)
            </p>
            <p
              className={`adm-tabular mt-1.5 font-mono text-2xl font-semibold ${
                darkMode ? 'text-emerald-300' : 'text-[#1E4B32]'
              }`}
            >
              <AnimatedTelemetryNumber value={signedCount} />
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              Khóa bất biến PostgreSQL Trigger + SHA-256
            </p>
          </div>
        </div>
      </section>

      {/* SECTION 1: Dải ký hiệu & Nhà cung cấp HĐĐT */}
      <section
        data-testid="einvoice-series-section"
        className={`rounded-3xl border p-6 ${cardCls}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              E-Invoice Series &amp; Providers · einvoice_series
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl">
              Dải ký hiệu &amp; Nhà cung cấp HĐĐT ({seriesList.length})
            </h3>
          </div>

          {canManageEInvoice ? (
            <button
              type="button"
              data-testid="einvoice-create-series-btn"
              onClick={() => setShowCreateSeriesModal(true)}
              className={`rounded-full px-4 py-2 text-xs font-semibold uppercase tracking-[0.14em] ${
                darkMode
                  ? 'bg-[#EBCF8F] text-[#1C1410]'
                  : 'bg-[#1C1410] text-[#EBCF8F]'
              }`}
            >
              + Tạo dải số mới
            </button>
          ) : null}
        </div>

        {seriesError ? (
          <p className="mt-4 rounded-2xl border border-[#8B2E2E]/40 bg-[#FFF5F4] px-4 py-3 text-xs text-[#8B2E2E] dark:bg-rose-950/40 dark:text-rose-200">
            {seriesError}
          </p>
        ) : seriesLoading ? (
          <p className={`mt-4 text-xs ${mutedCls}`}>
            Đang tải cấu hình dải ký hiệu hóa đơn điện tử...
          </p>
        ) : seriesList.length === 0 ? (
          <p className={`mt-4 rounded-2xl border p-6 text-center text-xs ${subCardCls} ${mutedCls}`}>
            Chưa có dải ký hiệu HĐĐT nào được cấu hình.
          </p>
        ) : (
          <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {seriesList.map((series) => (
              <article
                key={series.id}
                className={`rounded-2xl border p-4 text-xs ${subCardCls}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-base font-bold">
                        {series.symbol}
                      </span>
                      <span className="rounded-md bg-[#1C1410] px-2 py-0.5 font-mono text-[10px] text-[#EBCF8F]">
                        Mẫu {series.formCode}
                      </span>
                    </div>
                    <p className={`mt-0.5 font-mono text-[10.5px] ${goldTextCls}`}>
                      {EINVOICE_PROVIDER_LABEL[series.provider] || series.provider}
                    </p>
                  </div>
                  <span
                    className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                      series.isActive
                        ? darkMode
                          ? 'border-emerald-500/45 bg-emerald-950/55 text-emerald-300'
                          : 'border-[#2E6B47]/40 bg-[#EBF9F1] text-[#1E4B32]'
                        : 'border-[#B08A4A]/35 opacity-75'
                    }`}
                  >
                    {series.isActive ? 'Đang dùng' : 'Tạm ngưng'}
                  </span>
                </div>

                <div className="mt-3 grid grid-cols-2 gap-2 rounded-xl border border-[#B08A4A]/20 bg-white/75 p-2.5 font-mono text-[11px] dark:bg-[#140E0A]">
                  <div>
                    <span className={`block text-[9.5px] uppercase ${mutedCls}`}>
                      Số hiện tại (currentSeq)
                    </span>
                    <strong className="adm-tabular">
                      {String(series.currentSeq).padStart(8, '0')}
                    </strong>
                  </div>
                  <div>
                    <span className={`block text-[9.5px] uppercase ${mutedCls}`}>
                      Thuế suất VAT
                    </span>
                    <strong className={goldTextCls}>
                      {series.defaultVatRatePct}%
                    </strong>
                  </div>
                </div>

                <div className={`mt-2.5 space-y-0.5 text-[11px] ${secondaryCls}`}>
                  <p className="font-medium">{series.sellerLegalName}</p>
                  <p className="font-mono text-[10.5px]">
                    MST: <strong>{series.sellerTaxCode}</strong>
                    {series.taxAuthorityRegNo
                      ? ` · ĐK CQT: ${series.taxAuthorityRegNo}`
                      : ''}
                  </p>
                  <p className={`line-clamp-1 text-[10.5px] ${mutedCls}`}>
                    {series.sellerAddress}
                  </p>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* SECTION 2: Bảng Biên lai Mua hàng (BL-2026-...) */}
      <section
        data-testid="admin-receipts-section"
        className={`overflow-hidden rounded-3xl border ${cardCls}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#B08A4A]/20 px-6 py-4">
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Purchase Receipts · payment_receipts (ISO/IEC 18004 QR + HMAC-SHA256)
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl">
              Bảng Biên lai Mua hàng ({receiptPagination.total})
            </h3>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Lọc loại biên lai"
              value={receiptTypeFilter}
              onChange={(e) => {
                setReceiptTypeFilter(e.target.value as 'ALL' | ReceiptType);
                setReceiptPage(1);
              }}
              className={`rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Mọi loại biên lai</option>
              <option value={ReceiptType.PAYMENT}>Thanh toán (PAYMENT)</option>
              <option value={ReceiptType.COD_COLLECTED}>
                Thu hộ COD (COD_COLLECTED)
              </option>
              <option value={ReceiptType.REFUND_VOUCHER}>
                Hoàn tiền (REFUND_VOUCHER)
              </option>
            </select>

            <input
              type="date"
              aria-label="Biên lai từ ngày"
              value={receiptDateFrom}
              onChange={(e) => {
                setReceiptDateFrom(e.target.value);
                setReceiptPage(1);
              }}
              className={`rounded-full border px-3 py-1.5 font-mono text-xs outline-none ${inputCls}`}
            />
            <input
              type="date"
              aria-label="Biên lai đến ngày"
              value={receiptDateTo}
              onChange={(e) => {
                setReceiptDateTo(e.target.value);
                setReceiptPage(1);
              }}
              className={`rounded-full border px-3 py-1.5 font-mono text-xs outline-none ${inputCls}`}
            />

            <input
              type="search"
              value={receiptSearch}
              onChange={(e) => {
                setReceiptSearch(e.target.value);
                setReceiptPage(1);
              }}
              placeholder="Tìm số BL-2026... hoặc mã đơn..."
              className={`w-56 rounded-full border px-3.5 py-1.5 font-mono text-xs outline-none ${inputCls}`}
            />
          </div>
        </div>

        {receiptsError ? (
          <div className="p-6 text-xs text-[#8B2E2E] dark:text-rose-300">
            {receiptsError}
          </div>
        ) : receiptsLoading ? (
          <div className={`p-8 text-center text-xs ${mutedCls}`}>
            Đang tải danh sách Biên lai Mua hàng...
          </div>
        ) : receipts.length === 0 ? (
          <div className={`p-8 text-center text-xs ${mutedCls}`}>
            Chưa có biên lai nào khớp bộ lọc hiện tại.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead
                className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}
              >
                <tr>
                  <th className="px-5 py-3">Số biên lai (BL)</th>
                  <th className="px-4 py-3">Mã đơn hàng</th>
                  <th className="px-4 py-3">Loại biên lai</th>
                  <th className="px-4 py-3">Phương thức</th>
                  <th className="px-4 py-3 text-right">Số tiền</th>
                  <th className="px-4 py-3">Thời gian thu</th>
                  <th className="px-5 py-3 text-right">Chứng từ &amp; Xác thực QR</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#B08A4A]/15">
                {receipts.map((receipt) => {
                  const typeMeta =
                    RECEIPT_TYPE_META[receipt.receiptType] ??
                    RECEIPT_TYPE_META[ReceiptType.PAYMENT];
                  const verifyUrl = buildPublicReceiptVerifyUrl(
                    receipt.publicVerifyToken,
                    receipt.publicVerifyUrl,
                  );

                  return (
                    <tr key={receipt.id} className={rowHoverCls}>
                      <td className="px-5 py-3.5 align-top">
                        <p className="font-mono text-xs font-bold">
                          {receipt.receiptNumber}
                        </p>
                        {receipt.rmaId ? (
                          <p className={`mt-0.5 font-mono text-[10px] ${mutedCls}`}>
                            RMA: {receipt.rmaId.slice(0, 12)}
                          </p>
                        ) : null}
                      </td>

                      <td className="px-4 py-3.5 align-top font-mono font-semibold">
                        {receipt.orderCode}
                      </td>

                      <td className="px-4 py-3.5 align-top">
                        <span
                          className={`inline-flex rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                            darkMode ? typeMeta.darkCls : typeMeta.lightCls
                          }`}
                        >
                          {typeMeta.label}
                        </span>
                      </td>

                      <td className="px-4 py-3.5 align-top">
                        <span className="rounded-md bg-[#1C1410] px-2 py-0.5 font-mono text-[10px] font-semibold text-[#EBCF8F]">
                          {receipt.paymentMethod}
                        </span>
                      </td>

                      <td className="adm-tabular px-4 py-3.5 text-right align-top font-mono font-semibold">
                        <p>{FORMAT_VND(receipt.amountVnd)}</p>
                        <p className={`mt-0.5 max-w-[200px] truncate font-sans text-[10px] font-normal italic ${mutedCls}`}>
                          {receipt.amountInWordsVi ||
                            numberToVietnameseDongWords(receipt.amountVnd)}
                        </p>
                      </td>

                      <td className={`px-4 py-3.5 align-top font-mono text-[10.5px] ${mutedCls}`}>
                        {formatDateTimeVi(receipt.paidAt || receipt.createdAt)}
                      </td>

                      <td className="px-5 py-3.5 text-right align-top">
                        <div className="flex flex-wrap justify-end gap-1.5">
                          <button
                            type="button"
                            data-testid={`receipt-download-pdf-${receipt.receiptNumber}`}
                            disabled={busyKey === `receipt-pdf-${receipt.id}`}
                            onClick={() => void handleDownloadReceiptPdf(receipt)}
                            className={`rounded-full border px-3 py-1 font-mono text-[10.5px] font-medium transition-colors disabled:opacity-50 ${
                              darkMode
                                ? 'border-[#EBCF8F]/45 text-[#EBCF8F] hover:bg-[#EBCF8F] hover:text-[#1C1410]'
                                : 'border-[#1C1410] bg-white text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]'
                            }`}
                          >
                            {busyKey === `receipt-pdf-${receipt.id}`
                              ? 'Đang tải...'
                              : '↓ Tải PDF'}
                          </button>
                          <a
                            href={verifyUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            data-testid={`receipt-verify-qr-${receipt.receiptNumber}`}
                            className={`rounded-full border px-3 py-1 text-[10.5px] font-medium transition-colors ${
                              darkMode
                                ? 'border-emerald-500/45 bg-emerald-950/45 text-emerald-300 hover:bg-emerald-900/60'
                                : 'border-[#2E6B47]/40 bg-[#EBF9F1] text-[#1E4B32] hover:bg-[#D7F1E2]'
                            }`}
                          >
                            Xác thực QR ↗
                          </a>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <PaginationBar
          page={receiptPagination.page}
          pageSize={receiptLimit}
          totalItems={receiptPagination.total}
          onPageChange={(nextPage) => setReceiptPage(nextPage)}
          onPageSizeChange={(nextLimit) => {
            setReceiptLimit(nextLimit);
            setReceiptPage(1);
          }}
          pageSizeOptions={[10, 15, 20, 50, 100]}
          loading={receiptsLoading}
          itemLabel="biên lai"
        />
      </section>

      {/* SECTION 3: Bảng Hóa đơn Điện tử (1C26TTR-...) */}
      <section
        data-testid="admin-einvoices-section"
        className={`overflow-hidden rounded-3xl border ${cardCls}`}
      >
        <div className="space-y-3 border-b border-[#B08A4A]/20 px-6 py-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                Electronic Tax Invoices · einvoices (NĐ 123 / TT 78)
              </p>
              <h3 className="font-editorial mt-0.5 text-2xl">
                Bảng Hóa đơn Điện tử ({einvoicePagination.total})
              </h3>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* Export Tax Package (XML/JSON) — available to einvoice.read */}
              <div className="inline-flex items-center overflow-hidden rounded-full border border-[#B08A4A]/45">
                <select
                  aria-label="Định dạng gói kê khai thuế"
                  value={exportFormat}
                  onChange={(e) =>
                    setExportFormat(e.target.value as 'json' | 'xml')
                  }
                  className={`border-r border-[#B08A4A]/30 bg-transparent px-3 py-1.5 font-mono text-[11px] outline-none ${
                    darkMode ? 'text-[#EBCF8F]' : 'text-[#1C1410]'
                  }`}
                >
                  <option value="json" className="text-[#1C1410]">
                    JSON
                  </option>
                  <option value="xml" className="text-[#1C1410]">
                    XML
                  </option>
                </select>
                <button
                  type="button"
                  data-testid="einvoice-export-tax-package-btn"
                  disabled={busyKey === `export-${exportFormat}`}
                  onClick={() => void handleExportTaxPackage(exportFormat)}
                  className={`px-3.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                    darkMode
                      ? 'bg-[#231912] text-[#EBCF8F] hover:bg-[#32241A]'
                      : 'bg-[#FBF7EF] text-[#1C1410] hover:bg-[#F4EBDA]'
                  }`}
                >
                  {busyKey === `export-${exportFormat}`
                    ? 'Đang xuất gói...'
                    : `↓ Xuất gói kê khai thuế (${exportFormat.toUpperCase()})`}
                </button>
              </div>

              <button
                type="button"
                data-testid="einvoice-export-combined-tax-btn"
                disabled={busyKey === 'export-combined-vat'}
                onClick={() => void handleExportCombinedTaxRegister()}
                className={`rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-colors disabled:opacity-50 ${
                  darkMode
                    ? 'border-emerald-500/45 bg-emerald-950/50 text-emerald-200 hover:bg-emerald-900/60'
                    : 'border-[#2E6B47]/45 bg-[#EBF9F1] text-[#1E4B32] hover:bg-[#DCF3E6]'
                }`}
              >
                {busyKey === 'export-combined-vat'
                  ? 'Đang tổng hợp Đầu ra + Đầu vào...'
                  : `↓ Bảng kê Đầu ra + Đầu vào (${inputVatStats.vatInvoiceCount} HĐ xưởng · Khấu trừ ${FORMAT_VND(inputVatStats.deductibleVatVnd)})`}
              </button>

              {canManageEInvoice ? (
                <button
                  type="button"
                  data-testid="einvoice-issue-by-order-btn"
                  onClick={() => setShowIssueByOrderModal(true)}
                  className={`rounded-full px-4 py-2 text-xs font-semibold uppercase tracking-[0.14em] ${
                    darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                  }`}
                >
                  + Phát hành HĐĐT mới
                </button>
              ) : null}
            </div>
          </div>

          {/* Multi-filter bar */}
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Lọc trạng thái HĐĐT"
              value={invStatusFilter}
              onChange={(e) => {
                setInvStatusFilter(e.target.value as 'ALL' | EInvoiceStatus);
                setInvPage(1);
              }}
              className={`rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Mọi trạng thái HĐĐT</option>
              {Object.values(EInvoiceStatus).map((st) => (
                <option key={st} value={st}>
                  {st} · {EINVOICE_STATUS_META[st].label}
                </option>
              ))}
            </select>

            <select
              aria-label="Lọc loại HĐĐT"
              value={invKindFilter}
              onChange={(e) => {
                setInvKindFilter(e.target.value as 'ALL' | EInvoiceKind);
                setInvPage(1);
              }}
              className={`rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Mọi loại hóa đơn</option>
              <option value={EInvoiceKind.ORIGINAL}>ORIGINAL · HĐ Gốc</option>
              <option value={EInvoiceKind.ADJUSTMENT_DECREASE}>
                ADJUSTMENT_DECREASE · Điều chỉnh giảm
              </option>
              <option value={EInvoiceKind.ADJUSTMENT_INCREASE}>
                ADJUSTMENT_INCREASE · Điều chỉnh tăng
              </option>
              <option value={EInvoiceKind.REPLACEMENT}>
                REPLACEMENT · Thay thế
              </option>
            </select>

            <input
              type="date"
              aria-label="HĐĐT từ ngày"
              value={invDateFrom}
              onChange={(e) => {
                setInvDateFrom(e.target.value);
                setInvPage(1);
              }}
              className={`rounded-full border px-3 py-1.5 font-mono text-xs outline-none ${inputCls}`}
            />
            <input
              type="date"
              aria-label="HĐĐT đến ngày"
              value={invDateTo}
              onChange={(e) => {
                setInvDateTo(e.target.value);
                setInvPage(1);
              }}
              className={`rounded-full border px-3 py-1.5 font-mono text-xs outline-none ${inputCls}`}
            />

            <input
              type="search"
              value={invOrderSearch}
              onChange={(e) => {
                setInvOrderSearch(e.target.value);
                setInvPage(1);
              }}
              placeholder="Lọc mã đơn (TX-2026...)"
              className={`w-44 rounded-full border px-3.5 py-1.5 font-mono text-xs outline-none ${inputCls}`}
            />

            <input
              type="search"
              value={invMstSearch}
              onChange={(e) => {
                setInvMstSearch(e.target.value);
                setInvPage(1);
              }}
              placeholder="Lọc MST người mua..."
              className={`w-44 rounded-full border px-3.5 py-1.5 font-mono text-xs outline-none ${inputCls}`}
            />
          </div>
        </div>

        {einvoicesError ? (
          <div className="p-6 text-xs text-[#8B2E2E] dark:text-rose-300">
            {einvoicesError}
          </div>
        ) : einvoicesLoading ? (
          <div className={`p-8 text-center text-xs ${mutedCls}`}>
            Đang tải danh sách Hóa đơn Điện tử...
          </div>
        ) : einvoices.length === 0 ? (
          <div className={`p-8 text-center text-xs ${mutedCls}`}>
            Chưa có hóa đơn điện tử nào khớp bộ lọc hiện tại.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead
                className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}
              >
                <tr>
                  <th className="px-5 py-3">Ký hiệu &amp; Số HĐ</th>
                  <th className="px-4 py-3">Đơn hàng &amp; Người mua</th>
                  <th className="px-4 py-3 text-right">Giá trị &amp; VAT</th>
                  <th className="px-4 py-3">Trạng thái &amp; Mã CQT</th>
                  <th className="px-5 py-3 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#B08A4A]/15">
                {einvoices.map((inv) => {
                  const statusMeta =
                    EINVOICE_STATUS_META[inv.status] ??
                    EINVOICE_STATUS_META[EInvoiceStatus.DRAFT];
                  const kindMeta =
                    EINVOICE_KIND_META[inv.invoiceKind] ??
                    EINVOICE_KIND_META[EInvoiceKind.ORIGINAL];

                  const isDraftOrRequested =
                    inv.status === EInvoiceStatus.REQUESTED ||
                    inv.status === EInvoiceStatus.DRAFT;
                  const canAdjust =
                    canManageEInvoice &&
                    (inv.status === EInvoiceStatus.CQT_SIGNED ||
                      inv.status === EInvoiceStatus.SENT_TO_BUYER ||
                      inv.status === EInvoiceStatus.ADJUSTED);
                  const canReplace =
                    canManageEInvoice &&
                    (inv.status === EInvoiceStatus.CQT_SIGNED ||
                      inv.status === EInvoiceStatus.SENT_TO_BUYER);
                  const canCancel =
                    canManageEInvoice &&
                    (inv.status === EInvoiceStatus.CQT_SIGNED ||
                      inv.status === EInvoiceStatus.SENT_TO_BUYER ||
                      inv.status === EInvoiceStatus.ISSUED_XML);
                  const canDownloadDocs = !isDraftOrRequested;

                  return (
                    <tr key={inv.id} className={rowHoverCls}>
                      <td className="px-5 py-3.5 align-top">
                        <p className="font-mono text-xs font-bold">
                          {formatInvoiceDisplayNo(inv.symbol, inv.invoiceNumber)}
                        </p>
                        <div className="mt-1 flex flex-wrap gap-1">
                          <span
                            className={`rounded-full border px-2 py-0.5 font-mono text-[9.5px] font-semibold ${
                              darkMode ? kindMeta.darkCls : kindMeta.lightCls
                            }`}
                          >
                            {kindMeta.shortLabel}
                          </span>
                          {inv.parentInvoiceNumber ? (
                            <span
                              className={`rounded-full border border-[#B08A4A]/35 px-2 py-0.5 font-mono text-[9.5px] ${mutedCls}`}
                            >
                              Gốc:{' '}
                              {formatInvoiceDisplayNo(
                                inv.parentSymbol || inv.symbol,
                                inv.parentInvoiceNumber,
                              )}
                            </span>
                          ) : null}
                          {inv.rmaId ? (
                            <span className="rounded-full border border-rose-500/35 px-2 py-0.5 font-mono text-[9.5px] text-[#8B2E2E] dark:text-rose-300">
                              RMA
                            </span>
                          ) : null}
                        </div>
                        <p className={`mt-1 font-mono text-[10px] ${mutedCls}`}>
                          {formatDateTimeVi(inv.issuedAt || inv.createdAt)}
                        </p>
                      </td>

                      <td className="px-4 py-3.5 align-top">
                        <p className="font-mono text-xs font-semibold">
                          {inv.orderCode}
                        </p>
                        <p className="mt-0.5 text-[11px] font-medium">
                          {inv.buyerCompanyName ||
                            inv.buyerFullName ||
                            'Khách lẻ'}
                        </p>
                        <p className={`font-mono text-[10px] ${mutedCls}`}>
                          {inv.buyerType === BuyerVatType.CORPORATE
                            ? `DN · MST: ${inv.buyerTaxCode || '—'}`
                            : `Cá nhân${inv.buyerTaxCode ? ` · MST: ${inv.buyerTaxCode}` : ''}`}
                        </p>
                        {inv.buyerEmail ? (
                          <p className={`font-mono text-[10px] ${mutedCls}`}>
                            {inv.buyerEmail}
                          </p>
                        ) : null}
                      </td>

                      <td className="adm-tabular px-4 py-3.5 text-right align-top font-mono">
                        <p className="text-xs font-bold">
                          {FORMAT_VND(inv.grandTotalVnd)}
                        </p>
                        <p className={`text-[10px] ${mutedCls}`}>
                          Trước thuế: {FORMAT_VND(inv.subtotalBeforeVatVnd)}
                        </p>
                        <p className={`text-[10px] ${goldTextCls}`}>
                          VAT {inv.vatRatePct}%: {FORMAT_VND(inv.vatAmountVnd)}
                        </p>
                      </td>

                      <td className="px-4 py-3.5 align-top">
                        <span
                          className={`inline-flex rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                            darkMode ? statusMeta.darkCls : statusMeta.lightCls
                          }`}
                        >
                          {statusMeta.label}
                        </span>
                        {inv.cqtCode ? (
                          <p
                            title={inv.cqtCode}
                            className={`mt-1 max-w-[180px] truncate font-mono text-[10px] ${secondaryCls}`}
                          >
                            CQT: {inv.cqtCode}
                          </p>
                        ) : null}
                        {inv.lookupCode ? (
                          <p className={`font-mono text-[10px] ${mutedCls}`}>
                            Tra cứu: {inv.lookupCode}
                          </p>
                        ) : null}
                        {inv.form04ssRef ? (
                          <p className="font-mono text-[10px] text-[#8B2E2E] dark:text-rose-300">
                            04/SS: {inv.form04ssRef}
                          </p>
                        ) : null}
                      </td>

                      <td className="px-5 py-3.5 text-right align-top">
                        <div className="flex flex-wrap justify-end gap-1.5">
                          {/* Read / Download / Resend / Audit — einvoice.read (ORDER_STAFF & SUPER_ADMIN) */}
                          {canDownloadDocs ? (
                            <>
                              <button
                                type="button"
                                data-testid={`einvoice-download-pdf-${inv.id}`}
                                disabled={busyKey === `inv-pdf-${inv.id}`}
                                onClick={() =>
                                  void handleDownloadEInvoicePdf(inv)
                                }
                                className={`rounded-full border px-2.5 py-1 font-mono text-[10px] font-medium disabled:opacity-50 ${
                                  darkMode
                                    ? 'border-[#EBCF8F]/45 text-[#EBCF8F] hover:bg-[#EBCF8F] hover:text-[#1C1410]'
                                    : 'border-[#1C1410] bg-white text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]'
                                }`}
                              >
                                ↓ PDF
                              </button>
                              <button
                                type="button"
                                data-testid={`einvoice-download-xml-${inv.id}`}
                                disabled={busyKey === `inv-xml-${inv.id}`}
                                onClick={() =>
                                  void handleDownloadEInvoiceXml(inv)
                                }
                                className={`rounded-full border px-2.5 py-1 font-mono text-[10px] font-medium disabled:opacity-50 ${
                                  darkMode
                                    ? 'border-[#B08A4A]/45 text-[#DFD2C2] hover:bg-[#2E2118]'
                                    : 'border-[#B08A4A]/50 bg-[#FBF7EF] text-[#5C431C] hover:bg-[#F4EBDA]'
                                }`}
                              >
                                ↓ XML
                              </button>
                              <button
                                type="button"
                                data-testid={`einvoice-resend-btn-${inv.id}`}
                                disabled={busyKey === `inv-resend-${inv.id}`}
                                onClick={() => void handleResendEmail(inv)}
                                className={`rounded-full border px-2.5 py-1 text-[10px] font-medium disabled:opacity-50 ${
                                  darkMode
                                    ? 'border-sky-500/45 text-sky-300 hover:bg-sky-950/50'
                                    : 'border-[#2E5A8B]/40 bg-[#F2F7FC] text-[#1E4066] hover:bg-[#E2EEF9]'
                                }`}
                              >
                                {busyKey === `inv-resend-${inv.id}`
                                  ? 'Đang gửi...'
                                  : 'Gửi lại Email'}
                              </button>
                            </>
                          ) : null}

                          <button
                            type="button"
                            data-testid={`einvoice-audit-btn-${inv.id}`}
                            onClick={() => setAuditTarget(inv)}
                            className={`rounded-full border px-2.5 py-1 font-mono text-[10px] ${
                              darkMode
                                ? 'border-[#B08A4A]/40 text-[#EBCF8F] hover:bg-[#2A1E17]'
                                : 'border-[#B08A4A]/45 text-[#5C4B41] hover:bg-[#F4EBDA]'
                            }`}
                          >
                            Audit / SHA256
                          </button>

                          {/* STRICT SUPER_ADMIN (einvoice.manage) ONLY mutations */}
                          {canManageEInvoice && isDraftOrRequested ? (
                            <button
                              type="button"
                              data-testid={`einvoice-issue-btn-${inv.id}`}
                              onClick={() => setIssueTarget(inv)}
                              className="rounded-full bg-[#1E4B32] px-3 py-1 text-[10px] font-semibold text-white hover:opacity-90"
                            >
                              Phát hành
                            </button>
                          ) : null}

                          {canAdjust ? (
                            <button
                              type="button"
                              data-testid={`einvoice-adjust-btn-${inv.id}`}
                              onClick={() => setAdjustTarget(inv)}
                              className={`rounded-full border px-2.5 py-1 text-[10px] font-medium ${
                                darkMode
                                  ? 'border-amber-500/45 bg-amber-950/40 text-amber-200 hover:bg-amber-900/60'
                                  : 'border-[#B08A4A]/55 bg-[#FFF8EB] text-[#8A5A12] hover:bg-[#F4EBDA]'
                              }`}
                            >
                              Điều chỉnh
                            </button>
                          ) : null}

                          {canReplace ? (
                            <button
                              type="button"
                              data-testid={`einvoice-replace-btn-${inv.id}`}
                              onClick={() => setReplaceTarget(inv)}
                              className={`rounded-full border px-2.5 py-1 text-[10px] font-medium ${
                                darkMode
                                  ? 'border-[#EBCF8F]/40 bg-[#2C2015] text-[#EBCF8F]'
                                  : 'border-[#8A672C]/45 bg-white text-[#8A672C] hover:bg-[#F4EBDA]'
                              }`}
                            >
                              Thay thế
                            </button>
                          ) : null}

                          {canCancel ? (
                            <button
                              type="button"
                              data-testid={`einvoice-cancel-btn-${inv.id}`}
                              onClick={() => setCancelTarget(inv)}
                              className="rounded-full border border-[#8B2E2E]/50 bg-[#FFF5F4] px-2.5 py-1 text-[10px] font-medium text-[#8B2E2E] hover:bg-[#8B2E2E] hover:text-white dark:bg-rose-950/60 dark:text-rose-200"
                            >
                              Hủy 04/SS
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <PaginationBar
          page={einvoicePagination.page}
          pageSize={invLimit}
          totalItems={einvoicePagination.total}
          onPageChange={(nextPage) => setInvPage(nextPage)}
          onPageSizeChange={(nextLimit) => {
            setInvLimit(nextLimit);
            setInvPage(1);
          }}
          pageSizeOptions={[10, 15, 20, 50, 100]}
          loading={einvoicesLoading}
          itemLabel="hóa đơn điện tử"
        />
      </section>

      {/* STRICT SUPER_ADMIN (einvoice.manage) ONLY Modals */}
      {canManageEInvoice ? (
        <>
          <CreateEInvoiceSeriesModal
            open={showCreateSeriesModal}
            darkMode={darkMode}
            onClose={() => setShowCreateSeriesModal(false)}
            onCreated={refreshAll}
            onNotify={notify}
          />
          <IssueEInvoiceModal
            mode="BY_ORDER"
            open={showIssueByOrderModal}
            seriesList={seriesList}
            darkMode={darkMode}
            onClose={() => setShowIssueByOrderModal(false)}
            onDone={refreshAll}
            onNotify={notify}
          />
          <IssueEInvoiceModal
            mode="BY_ID"
            invoice={issueTarget}
            open={Boolean(issueTarget)}
            seriesList={seriesList}
            darkMode={darkMode}
            onClose={() => setIssueTarget(null)}
            onDone={refreshAll}
            onNotify={notify}
          />
          <AdjustEInvoiceModal
            invoice={adjustTarget}
            darkMode={darkMode}
            onClose={() => setAdjustTarget(null)}
            onDone={refreshAll}
            onNotify={notify}
          />
          <ReplaceEInvoiceModal
            invoice={replaceTarget}
            darkMode={darkMode}
            onClose={() => setReplaceTarget(null)}
            onDone={refreshAll}
            onNotify={notify}
          />
          <CancelEInvoiceModal
            invoice={cancelTarget}
            darkMode={darkMode}
            onClose={() => setCancelTarget(null)}
            onDone={refreshAll}
            onNotify={notify}
          />
        </>
      ) : null}

      {/* Audit Logs & xml_sha256 Drawer — einvoice.read (ORDER_STAFF & SUPER_ADMIN) */}
      <EInvoiceAuditDrawer
        invoice={auditTarget}
        darkMode={darkMode}
        onClose={() => setAuditTarget(null)}
        onDownloadPdf={handleDownloadEInvoicePdf}
        onDownloadXml={handleDownloadEInvoiceXml}
      />
    </div>
  );
}
