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
  hasAdminPermission,
  triggerBlobDownload,
  type PaginationMeta,
} from '@/lib/api-client';
import { AdminModalShell } from '../../AdminModalShell';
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
  formatPaymentMethodVi,
  type FinanceNotifyPayload,
} from './einvoice-utils';

export interface EInvoiceFinancePanelProps {
  roles: readonly Role[];
  darkMode?: boolean;
  standaloneHeaderTitle?: string;
  onNotify?: (payload: FinanceNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

type EInvoiceDocTab = 'RECEIPTS' | 'EINVOICES';

export function EInvoiceFinancePanel({
  roles,
  darkMode = false,
  standaloneHeaderTitle,
  onNotify,
  onRefreshOverview,
}: EInvoiceFinancePanelProps) {
  const canReadEInvoice = useMemo(
    () =>
      roles.includes(Role.SUPER_ADMIN) ||
      hasAdminPermission(roles, Permission.EINVOICE_READ),
    [roles],
  );
  const canManageEInvoice = useMemo(
    () =>
      roles.includes(Role.SUPER_ADMIN) ||
      hasAdminPermission(roles, Permission.EINVOICE_MANAGE),
    [roles],
  );

  const notify = useCallback(
    (payload: FinanceNotifyPayload) => {
      if (onNotify) onNotify(payload);
      else emitPortalToast(payload);
    },
    [onNotify],
  );

  // Active single-table view + Series config drawer state
  const [activeDocTab, setActiveDocTab] = useState<EInvoiceDocTab>('RECEIPTS');
  const [showSeriesDrawer, setShowSeriesDrawer] = useState(false);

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
          'Chưa thể tải cấu hình dải ký hiệu hóa đơn điện tử.',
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
          'Chưa thể tải danh sách Biên lai Mua hàng.',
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
          'Chưa thể tải danh sách Hóa đơn Điện tử.',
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

  const [fullPeriodOutputVatVnd, setFullPeriodOutputVatVnd] = useState<
    number | null
  >(null);

  const loadFullPeriodOutputVat = useCallback(async () => {
    if (!canReadEInvoice) return;
    const qs = buildQueryString({
      page: 1,
      limit: 500,
      status: invStatusFilter !== 'ALL' ? invStatusFilter : undefined,
      invoiceKind: invKindFilter !== 'ALL' ? invKindFilter : undefined,
      orderCode: invOrderSearch.trim() || undefined,
      buyerTaxCode: invMstSearch.trim() || undefined,
      dateFrom: invDateFrom || undefined,
      dateTo: invDateTo || undefined,
    });
    const res = await adminFetch<unknown>(`/api/v1/admin/einvoices${qs}`);
    if (!res.ok) return;
    const parsed = extractPaginatedList<EInvoiceDTO>(
      res.data,
      ['items', 'einvoices', 'invoices', 'list'],
      500,
    );
    if (parsed.items.length >= parsed.pagination.total) {
      setFullPeriodOutputVatVnd(
        parsed.items.reduce(
          (acc, e) => acc + (Number(e.vatAmountVnd ?? 0) || 0),
          0,
        ),
      );
    } else {
      setFullPeriodOutputVatVnd(null);
    }
  }, [
    canReadEInvoice,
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

  useEffect(() => {
    void loadFullPeriodOutputVat();
  }, [loadFullPeriodOutputVat]);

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
    const vatInvoices = supplierInputInvoices.filter((i) => {
      if (i.docType === SupplierInvoiceDocType.INTERNAL_STATEMENT) return false;
      const dt = (i.invoiceDate || i.createdAt || '').slice(0, 10);
      if (invDateFrom && dt && dt < invDateFrom) return false;
      if (invDateTo && dt && dt > invDateTo) return false;
      return true;
    });
    const deductibleVatVnd = vatInvoices.reduce(
      (acc, i) => acc + (Number(i.vatAmountVnd ?? 0) || 0),
      0,
    );
    const outputVatOnPageVnd = einvoices.reduce(
      (acc, e) => acc + (Number(e.vatAmountVnd ?? 0) || 0),
      0,
    );
    const outputVatFullVnd =
      einvoices.length >= einvoicePagination.total
        ? outputVatOnPageVnd
        : fullPeriodOutputVatVnd;
    return {
      vatInvoiceCount: vatInvoices.length,
      deductibleVatVnd,
      outputVatOnPageVnd,
      outputVatFullVnd,
      netVatPreviewVnd:
        outputVatFullVnd !== null ? outputVatFullVnd - deductibleVatVnd : null,
    };
  }, [
    supplierInputInvoices,
    einvoices,
    einvoicePagination.total,
    fullPeriodOutputVatVnd,
    invDateFrom,
    invDateTo,
  ]);

  const signedCount = useMemo(
    () =>
      einvoices.filter(
        (e) =>
          e.status === EInvoiceStatus.CQT_SIGNED ||
          e.status === EInvoiceStatus.SENT_TO_BUYER,
      ).length,
    [einvoices],
  );

  // Modern Retail Ops semantic theme tokens
  const cardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const secondaryCls = darkMode ? 'text-zinc-300' : 'text-zinc-600';
  const goldTextCls = 'text-[var(--adm-text)]';
  const inputCls =
    'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const tableHeadCls =
    'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
  const rowHoverCls = 'hover:bg-[var(--adm-surface-subtle)]/75';

  if (!canReadEInvoice) {
    return (
      <section className={`rounded-xl border p-6 text-xs ${cardCls}`}>
        <p className={`ledger-eyebrow ${goldTextCls}`}>Phân quyền chứng từ thuế</p>
        <h3 className="font-editorial mt-1 text-2xl">
          Không có quyền truy cập Biên lai &amp; Hóa đơn Điện tử
        </h3>
        <p className={`mt-1 ${mutedCls}`}>
          Tài khoản cần được cấp quyền xem hoặc quản lý hóa đơn điện tử để truy cập và tải chứng từ thuế.
        </p>
      </section>
    );
  }

  return (
    <div data-testid="einvoice-finance-panel" className="space-y-4">
      {/* Top Tax Summary, 2-Pill Single-Table Switcher & Series Drawer Trigger */}
      <section className={`rounded-xl border p-5 ${cardCls}`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                NĐ 123/2020/NĐ-CP · Thông tư 78/2021/TT-BTC · Biên lai mã QR xác thực
              </p>
              <span
                data-testid="einvoice-rbac-mode-badge"
                className={`rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                  canManageEInvoice
                    ? darkMode
                      ? 'border-emerald-500/45 bg-emerald-950/55 text-emerald-300'
                      : 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]'
                    : darkMode
                      ? 'border-amber-500/45 bg-amber-950/50 text-amber-300'
                      : 'border-[#B45309]/35 bg-[#FFFBEB] text-[#B45309]'
                }`}
              >
                {canManageEInvoice
                  ? 'Toàn quyền phát hành & điều chỉnh hóa đơn'
                  : 'Chế độ tra cứu, tải PDF/XML & gửi lại email'}
              </span>
            </div>
            <h3 className="font-editorial mt-1 text-2xl font-normal tracking-tight">
              {standaloneHeaderTitle ||
                'Trung tâm Biên lai Mua hàng & Hóa đơn Điện tử GTGT'}
            </h3>
            <p className={`mt-0.5 text-xs ${mutedCls}`}>
              Quản lý biên lai mua hàng điện tử kèm mã QR tra cứu và hóa đơn thuế GTGT chuẩn Thông tư 78.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="einvoice-open-series-drawer-btn"
              onClick={() => setShowSeriesDrawer(true)}
              className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-4 py-2 text-xs font-semibold text-[var(--adm-text)] hover:opacity-85"
            >
              Cấu hình ký hiệu hóa đơn ({seriesList.length})
            </button>
            <button
              type="button"
              onClick={() => void refreshAll()}
              className="rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90"
            >
              Làm mới chứng từ
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <div className={`telemetry-spotlight-card rounded-2xl border p-3.5 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Dải ký hiệu đang hoạt động
            </p>
            <p className="adm-tabular mt-1 font-mono text-xl font-semibold">
              {activeSeries ? activeSeries.symbol : '—'}
            </p>
            <p className={`mt-0.5 font-mono text-[11px] ${secondaryCls}`}>
              {activeSeries
                ? `Số hiện tại: ${String(activeSeries.currentSeq).padStart(8, '0')} · VAT ${activeSeries.defaultVatRatePct}%`
                : 'Chưa bật dải ký hiệu hoạt động'}
            </p>
          </div>

          <div className={`telemetry-spotlight-card rounded-2xl border p-3.5 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Tổng Biên lai (BL)
            </p>
            <p className="adm-tabular mt-1 font-mono text-2xl font-semibold">
              <AnimatedTelemetryNumber value={receiptPagination.total} />
            </p>
            <p className={`mt-0.5 text-[11px] ${secondaryCls}`}>
              Thanh toán · Thu hộ COD · Hoàn tiền
            </p>
          </div>

          <div className={`telemetry-spotlight-card rounded-2xl border p-3.5 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Tổng Hóa đơn Điện tử
            </p>
            <p className={`adm-tabular mt-1 font-mono text-2xl font-semibold ${goldTextCls}`}>
              <AnimatedTelemetryNumber value={einvoicePagination.total} />
            </p>
            <p className={`mt-0.5 text-[11px] ${secondaryCls}`}>
              Hóa đơn gốc · Điều chỉnh · Thay thế
            </p>
          </div>

          <div className={`telemetry-spotlight-card rounded-2xl border p-3.5 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}>
              Đã cấp mã Cơ quan Thuế
            </p>
            <p
              className={`adm-tabular mt-1 font-mono text-2xl font-semibold ${
                darkMode ? 'text-emerald-300' : 'text-[#15803D]'
              }`}
            >
              <AnimatedTelemetryNumber value={signedCount} />
            </p>
            <p className={`mt-0.5 text-[11px] ${secondaryCls}`}>
              Đã khóa bảo mật chứng từ
            </p>
          </div>
        </div>

        {/* Clean 2-Pill View Switcher: strictly 1 table visible at a time */}
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-[var(--adm-border)] pt-3.5">
          <button
            type="button"
            data-testid="einvoice-doc-pill-receipts"
            onClick={() => setActiveDocTab('RECEIPTS')}
            className={`rounded-full px-4 py-1.5 text-xs font-semibold transition-colors ${
              activeDocTab === 'RECEIPTS'
                ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
            }`}
          >
            1. Biên lai mua hàng ({receiptPagination.total})
          </button>
          <button
            type="button"
            data-testid="einvoice-doc-pill-einvoices"
            onClick={() => setActiveDocTab('EINVOICES')}
            className={`rounded-full px-4 py-1.5 text-xs font-semibold transition-colors ${
              activeDocTab === 'EINVOICES'
                ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
            }`}
          >
            2. Hóa đơn thuế GTGT ({einvoicePagination.total})
          </button>
        </div>
      </section>

      {/* SLIDE-OVER DRAWER: Cấu hình ký hiệu hóa đơn */}
      <AdminModalShell
        open={showSeriesDrawer}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Cấu hình ký hiệu hóa đơn điện tử"
        testId="einvoice-series-section"
        maxWidthClassName="max-w-2xl"
        eyebrow=""
        title={`Dải ký hiệu & Nhà cung cấp HĐĐT (${seriesList.length})`}
        headerActions={
          canManageEInvoice ? (
            <button
              type="button"
              data-testid="einvoice-create-series-btn"
              onClick={() => setShowCreateSeriesModal(true)}
              className="rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90"
            >
              + Tạo dải số mới
            </button>
          ) : undefined
        }
        onClose={() => setShowSeriesDrawer(false)}
        cancelLabel="Đóng"
      >
        {seriesError ? (
          <p className="rounded-2xl border border-[#C81E1E]/35 bg-[#FEF2F2] px-4 py-3 text-xs text-[#C81E1E] dark:bg-rose-950/40 dark:text-rose-200">
            {seriesError}
          </p>
        ) : seriesLoading ? (
          <p className={`text-xs ${mutedCls}`}>
            Đang tải cấu hình dải ký hiệu hóa đơn điện tử...
          </p>
        ) : seriesList.length === 0 ? (
          <p className={`rounded-2xl border p-6 text-center text-xs ${subCardCls} ${mutedCls}`}>
            Chưa có dải ký hiệu hóa đơn điện tử nào được cấu hình.
          </p>
        ) : (
          <div className="space-y-3">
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
                      <span className="rounded-md bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[10px] text-[var(--adm-surface)]">
                        Mẫu {series.formCode}
                      </span>
                    </div>
                    <p className={`mt-0.5 text-[11px] ${goldTextCls}`}>
                      {EINVOICE_PROVIDER_LABEL[series.provider] || 'Tổ chức hóa đơn điện tử'}
                    </p>
                  </div>
                  <span
                    className={`rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                      series.isActive
                        ? darkMode
                          ? 'border-emerald-500/45 bg-emerald-950/55 text-emerald-300'
                          : 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]'
                        : 'border-[var(--adm-border-strong)] opacity-75'
                    }`}
                  >
                    {series.isActive ? 'Đang dùng' : 'Tạm ngưng'}
                  </span>
                </div>

                <div className="mt-3 grid grid-cols-2 gap-2 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-2.5 font-mono text-[11px]">
                  <div>
                    <span className={`block font-sans text-[10px] ${mutedCls}`}>
                      Số hóa đơn hiện tại
                    </span>
                    <strong className="adm-tabular">
                      {String(series.currentSeq).padStart(8, '0')}
                    </strong>
                  </div>
                  <div>
                    <span className={`block font-sans text-[10px] ${mutedCls}`}>
                      Thuế suất VAT mặc định
                    </span>
                    <strong className={goldTextCls}>
                      {series.defaultVatRatePct}%
                    </strong>
                  </div>
                </div>

                <div className={`mt-2.5 space-y-0.5 text-[11px] ${secondaryCls}`}>
                  <p className="font-medium">{series.sellerLegalName}</p>
                  <p className="font-mono text-[10.5px]">
                    Mã số thuế: <strong>{series.sellerTaxCode}</strong>
                    {series.taxAuthorityRegNo
                      ? ` · Mã đăng ký thuế: ${series.taxAuthorityRegNo}`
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
      </AdminModalShell>

      {/* VIEW 1: Bảng Biên lai Mua hàng (BL-2026-...) */}
      {activeDocTab === 'RECEIPTS' ? (
      <section
        data-testid="admin-receipts-section"
        className={`overflow-hidden rounded-xl border ${cardCls}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--adm-border)] px-6 py-4">
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Biên lai bán lẻ kèm mã QR xác thực chống giả mạo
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
              <option value={ReceiptType.PAYMENT}>Biên lai thanh toán</option>
              <option value={ReceiptType.COD_COLLECTED}>
                Biên lai thu hộ COD
              </option>
              <option value={ReceiptType.REFUND_VOUCHER}>
                Chứng từ hoàn tiền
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
          <div className="p-6 text-xs text-[#C81E1E] dark:text-rose-300">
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
          <div className="overflow-x-auto w-full">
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
              <tbody className="divide-y divide-[var(--adm-border)]">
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

                      <td className="whitespace-nowrap px-4 py-3.5 align-top">
                        <span className="inline-block whitespace-nowrap rounded-md bg-[var(--adm-text)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--adm-surface)]">
                          {formatPaymentMethodVi(receipt.paymentMethod)}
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
                                ? 'border-[var(--adm-border-strong)] text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]'
                                : 'border-[var(--adm-text)] bg-[var(--adm-surface)] text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]'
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
                                : 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D] hover:bg-[#D1FAE5]'
                            }`}
                          >
                            Xác thực mã QR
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
      ) : null}

      {/* VIEW 2: Bảng Hóa đơn Điện tử GTGT */}
      {activeDocTab === 'EINVOICES' ? (
      <section
        data-testid="admin-einvoices-section"
        className={`overflow-hidden rounded-xl border ${cardCls}`}
      >
        <div className="space-y-3 border-b border-[var(--adm-border)] px-6 py-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                Hóa đơn thuế GTGT chuẩn Nghị định 123 &amp; Thông tư 78
              </p>
              <h3 className="font-editorial mt-0.5 text-2xl">
                Bảng Hóa đơn Thuế GTGT ({einvoicePagination.total})
              </h3>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* Export Tax Package (XML/JSON) — available to einvoice.read */}
              <div className="inline-flex items-center overflow-hidden rounded-full border border-[var(--adm-border-strong)]">
                <select
                  aria-label="Định dạng gói kê khai thuế"
                  value={exportFormat}
                  onChange={(e) =>
                    setExportFormat(e.target.value as 'json' | 'xml')
                  }
                  className={`border-r border-[var(--adm-border)] bg-transparent px-3 py-1.5 font-mono text-[11px] outline-none ${
                    'text-[var(--adm-text)]'
                  }`}
                >
                  <option value="json" className="text-[var(--adm-text)]">
                    JSON
                  </option>
                  <option value="xml" className="text-[var(--adm-text)]">
                    XML
                  </option>
                </select>
                <button
                  type="button"
                  data-testid="einvoice-export-tax-package-btn"
                  disabled={busyKey === `export-${exportFormat}`}
                  onClick={() => void handleExportTaxPackage(exportFormat)}
                  className={`px-3.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                    'bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:opacity-80'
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
                    : 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D] hover:bg-[#D1FAE5]'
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
                    'bg-[var(--adm-text)] text-[var(--adm-surface)]'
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
              <option value="ALL">Mọi trạng thái hóa đơn</option>
              {Object.values(EInvoiceStatus).map((st) => (
                <option key={st} value={st}>
                  {EINVOICE_STATUS_META[st].label}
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
              <option value={EInvoiceKind.ORIGINAL}>Hóa đơn gốc</option>
              <option value={EInvoiceKind.ADJUSTMENT_DECREASE}>
                Điều chỉnh giảm
              </option>
              <option value={EInvoiceKind.ADJUSTMENT_INCREASE}>
                Điều chỉnh tăng
              </option>
              <option value={EInvoiceKind.REPLACEMENT}>
                Hóa đơn thay thế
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

          <div
            data-testid="einvoice-vat-scope-summary"
            className={`flex flex-wrap items-center justify-between gap-2 rounded-2xl border px-4 py-2.5 font-mono text-[11px] tabular-nums ${subCardCls}`}
          >
            <span>
              {inputVatStats.outputVatFullVnd !== null ? (
                <>
                  VAT Đầu ra (toàn kỳ {einvoicePagination.total} HĐ):{' '}
                  <strong>{FORMAT_VND(inputVatStats.outputVatFullVnd)}</strong>
                </>
              ) : (
                <>
                  VAT Đầu ra (trang hiện tại {einvoices.length}/
                  {einvoicePagination.total} HĐ):{' '}
                  <strong>{FORMAT_VND(inputVatStats.outputVatOnPageVnd)}</strong>
                </>
              )}
            </span>
            <span>
              VAT Đầu vào khấu trừ ({inputVatStats.vatInvoiceCount} HĐ xưởng cùng kỳ):{' '}
              <strong className="text-[#15803D] dark:text-emerald-300">
                {FORMAT_VND(inputVatStats.deductibleVatVnd)}
              </strong>
            </span>
            <span>
              {inputVatStats.netVatPreviewVnd !== null ? (
                <>
                  VAT GTGT tạm tính phải nộp (toàn kỳ):{' '}
                  <strong>{FORMAT_VND(inputVatStats.netVatPreviewVnd)}</strong>
                </>
              ) : (
                <span className={mutedCls}>
                  Xuất &ldquo;Bảng kê Đầu ra + Đầu vào&rdquo; để đối trừ VAT ròng toàn kỳ
                </span>
              )}
            </span>
          </div>
        </div>

        {einvoicesError ? (
          <div className="p-6 text-xs text-[#C81E1E] dark:text-rose-300">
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
          <div className="overflow-x-auto w-full">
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
              <tbody className="divide-y divide-[var(--adm-border)]">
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
                              className={`rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 font-mono text-[9.5px] ${mutedCls}`}
                            >
                              Gốc:{' '}
                              {formatInvoiceDisplayNo(
                                inv.parentSymbol || inv.symbol,
                                inv.parentInvoiceNumber,
                              )}
                            </span>
                          ) : null}
                          {inv.rmaId ? (
                            <span className="rounded-full border border-rose-500/35 px-2 py-0.5 font-mono text-[9.5px] text-[#C81E1E] dark:text-rose-300">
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
                          <p className="font-mono text-[10px] text-[#C81E1E] dark:text-rose-300">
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
                                    ? 'border-[var(--adm-border-strong)] text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]'
                                    : 'border-[var(--adm-text)] bg-[var(--adm-surface)] text-[var(--adm-text)] hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]'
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
                                    ? 'border-[var(--adm-border-strong)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                                    : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:bg-[var(--adm-surface-subtle)]'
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
                                    : 'border-[#1D4ED8]/35 bg-[#EFF6FF] text-[#1D4ED8] hover:bg-[#DBEAFE]'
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
                            className={`rounded-full border px-2.5 py-1 text-[10px] font-medium ${
                              darkMode
                                ? 'border-[var(--adm-border-strong)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                                : 'border-[var(--adm-border-strong)] text-[var(--adm-text-muted)] hover:bg-[var(--adm-surface-subtle)]'
                            }`}
                          >
                            Kiểm tra toàn vẹn
                          </button>

                          {/* STRICT SUPER_ADMIN (einvoice.manage) ONLY mutations */}
                          {canManageEInvoice && isDraftOrRequested ? (
                            <button
                              type="button"
                              data-testid={`einvoice-issue-btn-${inv.id}`}
                              onClick={() => setIssueTarget(inv)}
                              className="rounded-full bg-[#15803D] px-3 py-1 text-[10px] font-semibold text-white hover:opacity-90"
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
                                  : 'border-[var(--adm-border-strong)] bg-[#FFFBEB] text-[#B45309] hover:bg-[var(--adm-surface-subtle)]'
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
                                  ? 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]'
                                  : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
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
                              className="rounded-full border border-[#C81E1E]/35 bg-[#FEF2F2] px-2.5 py-1 text-[10px] font-medium text-[#C81E1E] hover:bg-[#C81E1E] hover:text-white dark:bg-rose-950/60 dark:text-rose-200"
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
      ) : null}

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
