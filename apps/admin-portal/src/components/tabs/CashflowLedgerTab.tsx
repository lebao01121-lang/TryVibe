'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type JSX,
} from 'react';
import {
  Permission,
  Role,
} from '@atelier/contracts';
import {
  LiveComboAreaBarChart,
  LiveDonutBreakdownChart,
  type LiveComboChartPoint,
  type LiveDonutSegment,
} from '@atelier/motion-kit';
import {
  adminFetch,
  buildQueryString,
  downloadUtf8BomCsv,
  hasAdminPermission,
} from '@/lib/api-client';
import { formatDateTimeVi, formatVnd } from '@/lib/admin-format';
import type { AdminTabKey } from '@/lib/admin-navigation';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import {
  DownloadIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  ShieldLockIcon,
  TrashIcon,
} from '../AdminIcons';
import { AdminModalShell } from '../AdminModalShell';
import { emitPortalToast } from '../PortalToastBanner';
import {
  getVietnamTodayIso,
  resolveComboVndAxisScale,
  sanitizeRetailDisplayText,
  scaleDonutVndUnit,
  unwrapFinancialReportPayload,
  type FinancialReportGranularity,
} from './InboundAnalyticsTab';

export type CashflowEntryKind = 'IN' | 'OUT' | 'PAYABLE';
export type CashflowEntrySource =
  | 'ORDER_PAYMENT'
  | 'ORDER_REFUND'
  | 'SUPPLIER_PAID'
  | 'SUPPLIER_PAYABLE'
  | 'MANUAL_VOUCHER';

export interface CashflowLedgerKpis {
  totalCashInVnd: number;
  cashInCount: number;
  totalCashOutVnd: number;
  cashOutCount: number;
  netCashflowVnd: number;
  upcomingPayableVnd: number;
  upcomingPayableCount: number;
  nextDueDate: string | null;
  manualVoucherCount: number;
}

export interface CashflowLedgerSeriesPoint {
  bucketKey: string;
  label: string;
  cashInVnd: number;
  cashOutVnd: number;
  netCashflowVnd: number;
}

export interface CashflowBreakdownItem {
  id: string;
  label: string;
  kind: CashflowEntryKind;
  amountVnd: number;
  entryCount: number;
  sharePct: number;
}

export interface CashflowLedgerEntryRow {
  id: string;
  code: string;
  occurredAt: string;
  kind: CashflowEntryKind;
  source: CashflowEntrySource;
  category: string;
  title: string;
  paymentMethod: string;
  referenceCode: string | null;
  amountVnd: number;
  statusLabel: string;
  dueDate: string | null;
  canDelete: boolean;
}

export interface CashflowLedgerReportDto {
  granularity: FinancialReportGranularity;
  year: number;
  days: number;
  dateFrom: string;
  dateTo: string;
  costRedacted: boolean;
  kpis: CashflowLedgerKpis;
  series: CashflowLedgerSeriesPoint[];
  breakdown: CashflowBreakdownItem[];
  entries: CashflowLedgerEntryRow[];
}

export interface CashflowLedgerTabProps {
  roles: readonly Role[];
  darkMode?: boolean;
  onNavigateTab?: (tab: AdminTabKey) => void;
}

const EMPTY_CASHFLOW_KPIS: CashflowLedgerKpis = {
  totalCashInVnd: 0,
  cashInCount: 0,
  totalCashOutVnd: 0,
  cashOutCount: 0,
  netCashflowVnd: 0,
  upcomingPayableVnd: 0,
  upcomingPayableCount: 0,
  nextDueDate: null,
  manualVoucherCount: 0,
};

export const CASHFLOW_VOUCHER_CATEGORIES = [
  'Thanh toán công nợ xưởng may',
  'Chi phí thuê mặt bằng cửa hàng',
  'Lương & thưởng nhân sự ca trực',
  'Điện nước internet & bao bì',
  'Chi phí quảng cáo & KOL',
  'Khoản thu vận hành khác',
] as const;

export const CASHFLOW_VOUCHER_PAYMENT_METHODS: ReadonlyArray<{
  code: string;
  label: string;
}> = [
  { code: 'VIETQR', label: 'Chuyển khoản VietQR' },
  { code: 'CASH', label: 'Tiền mặt tại quầy' },
  { code: 'BANK_TRANSFER', label: 'Ủy nhiệm chi ngân hàng' },
];

export function formatCashflowPaymentMethodVi(
  method: string | null | undefined,
): string {
  const upper = String(method ?? '').trim().toUpperCase();
  const map: Record<string, string> = {
    VIETQR: 'Chuyển khoản VietQR',
    SEPAY_QR: 'Chuyển khoản VietQR',
    CASH: 'Tiền mặt tại quầy',
    POS_CARD: 'Quẹt thẻ tại quầy',
    BANK_TRANSFER: 'Ủy nhiệm chi ngân hàng',
    VNPAY: 'VNPay',
    MOMO: 'Ví MoMo',
    COD: 'Thu hộ khi giao (COD)',
    RESERVE_IN_STORE: 'Thanh toán tại cửa hàng (O2O)',
  };
  return map[upper] ?? (String(method ?? '').trim() || 'Chuyển khoản VietQR');
}

export function formatCashflowSourceVi(
  source: CashflowEntrySource | string,
): string {
  switch (source) {
    case 'ORDER_PAYMENT':
      return 'Thu tiền đơn bán hàng';
    case 'ORDER_REFUND':
      return 'Hoàn tiền đổi trả khách';
    case 'SUPPLIER_PAID':
      return 'Tất toán công nợ xưởng';
    case 'SUPPLIER_PAYABLE':
      return 'Công nợ xưởng chờ chi';
    case 'MANUAL_VOUCHER':
      return 'Phiếu thu / chi sổ quỹ';
    default:
      return 'Giao dịch sổ quỹ';
  }
}

export function formatCashflowKindBadgeVi(kind: CashflowEntryKind): {
  label: string;
  cls: string;
  amountCls: string;
  prefix: string;
} {
  if (kind === 'IN') {
    return {
      label: 'Thực thu (+)',
      cls: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
      amountCls: 'text-emerald-700 dark:text-emerald-300',
      prefix: '+',
    };
  }
  if (kind === 'OUT') {
    return {
      label: 'Thực chi (−)',
      cls: 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300',
      amountCls: 'text-rose-700 dark:text-rose-300',
      prefix: '−',
    };
  }
  return {
    label: 'Công nợ chờ chi',
    cls: 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300',
    amountCls: 'text-amber-700 dark:text-amber-300',
    prefix: '',
  };
}

export interface CreateCashflowVoucherDraft {
  direction: 'IN' | 'OUT';
  category: string;
  amountRaw: string;
  paymentMethod: string;
  occurredDate: string;
  referenceCode: string;
  title: string;
  note: string;
}

export function buildValidatedCashflowVoucherPayload(
  draft: CreateCashflowVoucherDraft,
):
  | {
      ok: true;
      payload: {
        direction: 'IN' | 'OUT';
        category: string;
        amountVnd: number;
        paymentMethod: string;
        occurredAt: string;
        referenceCode?: string;
        title: string;
        note?: string;
      };
    }
  | { ok: false; error: string } {
  const digits = draft.amountRaw.replace(/[^\d]/g, '');
  const amountVnd = digits ? Number.parseInt(digits, 10) : 0;
  if (
    !Number.isInteger(amountVnd) ||
    amountVnd <= 0 ||
    amountVnd > 50_000_000_000
  ) {
    return {
      ok: false,
      error: 'Vui lòng nhập số tiền hợp lệ lớn hơn 0₫ và không vượt quá 50.000.000.000₫.',
    };
  }
  const category = draft.category.trim();
  if (!category || category.length > 80) {
    return {
      ok: false,
      error: 'Vui lòng chọn nhóm hạng mục Thu / Chi.',
    };
  }
  const title = draft.title.trim();
  if (title.length < 2 || title.length > 280) {
    return {
      ok: false,
      error: 'Vui lòng nhập nội dung diễn giải từ 2 đến 280 ký tự.',
    };
  }
  const occurredDate = draft.occurredDate.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(occurredDate)) {
    return {
      ok: false,
      error: 'Vui lòng chọn ngày hạch toán hợp lệ.',
    };
  }
  const referenceCode = draft.referenceCode.trim();
  if (referenceCode.length > 80) {
    return {
      ok: false,
      error: 'Mã tham chiếu không vượt quá 80 ký tự.',
    };
  }
  const note = draft.note.trim();
  return {
    ok: true,
    payload: {
      direction: draft.direction,
      category,
      amountVnd,
      paymentMethod: draft.paymentMethod.trim() || 'VIETQR',
      occurredAt: `${occurredDate}T12:00:00+07:00`,
      ...(referenceCode ? { referenceCode } : {}),
      title,
      ...(note ? { note } : {}),
    },
  };
}

export function CashflowLedgerTab({
  roles,
  darkMode = false,
  onNavigateTab,
}: CashflowLedgerTabProps): JSX.Element {
  const currentVnToday = useMemo(() => getVietnamTodayIso(), []);
  const currentVnYear = useMemo(
    () => Number(currentVnToday.slice(0, 4)) || 2026,
    [currentVnToday],
  );
  const yearOptions = useMemo(
    () => [currentVnYear, currentVnYear - 1, currentVnYear - 2],
    [currentVnYear],
  );

  const canManageVouchers =
    roles.includes(Role.SUPER_ADMIN) ||
    hasAdminPermission(roles, Permission.ORDER_REFUND_APPROVE);

  const [granularity, setGranularity] =
    useState<FinancialReportGranularity>('day');
  const [days, setDays] = useState<7 | 14 | 30>(14);
  const [year, setYear] = useState<number>(currentVnYear);
  const [kindFilter, setKindFilter] = useState<'ALL' | CashflowEntryKind>(
    'ALL',
  );
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [report, setReport] = useState<CashflowLedgerReportDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // CRITICAL: Slide-Over Drawer MUST stay closed on mount (open === false)
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [submittingVoucher, setSubmittingVoucher] = useState<boolean>(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [draft, setDraft] = useState<CreateCashflowVoucherDraft>(() => ({
    direction: 'OUT',
    category: CASHFLOW_VOUCHER_CATEGORIES[0],
    amountRaw: '',
    paymentMethod: 'VIETQR',
    occurredDate: currentVnToday,
    referenceCode: '',
    title: '',
    note: '',
  }));

  const loadCashflowLedger = useCallback(
    async (notify = false) => {
      setLoading(true);
      setErrorMessage(null);
      const qs = buildQueryString({
        granularity,
        days: granularity === 'day' ? days : undefined,
        year,
      });
      const res = await adminFetch<unknown>(
        `/api/v1/admin/reports/cashflow-ledger${qs}`,
        { timeoutMs: 15_000 },
      );
      const parsed = res.ok
        ? unwrapFinancialReportPayload<CashflowLedgerReportDto>(
            res.data,
            'kpis',
          )
        : null;
      if (parsed) {
        setReport(parsed);
        if (notify) {
          emitPortalToast({
            kind: 'success',
            title: 'ĐÃ CẬP NHẬT SỔ QUỸ DÒNG TIỀN',
            message: 'Đã đồng bộ dữ liệu thực thu, thực chi và công nợ chờ chi mới nhất.',
          });
        }
      } else {
        setErrorMessage(
          res.error?.message ||
            'Chưa thể tải báo cáo thu chi và sổ quỹ dòng tiền.',
        );
      }
      setLoading(false);
    },
    [granularity, days, year],
  );

  useEffect(() => {
    void loadCashflowLedger(false);
  }, [loadCashflowLedger]);

  const costRedacted = Boolean(report?.costRedacted);
  const kpis = report?.kpis ?? EMPTY_CASHFLOW_KPIS;
  const series = useMemo(() => report?.series ?? [], [report]);
  const breakdown = useMemo(() => report?.breakdown ?? [], [report]);
  const entries = useMemo(() => report?.entries ?? [], [report]);

  const cashflowComboScale = useMemo(() => {
    const maxRawVnd = series.reduce(
      (acc, pt) =>
        Math.max(acc, Math.max(0, pt.cashInVnd), Math.max(0, pt.cashOutVnd)),
      0,
    );
    return resolveComboVndAxisScale(maxRawVnd);
  }, [series]);

  const chartPoints = useMemo<LiveComboChartPoint[]>(
    () =>
      series.map((pt) => ({
        label: pt.label,
        tooltipLabel: `${pt.label} · Dòng tiền ròng: ${formatVnd(pt.netCashflowVnd)}`,
        barValue: cashflowComboScale.scaleValue(pt.cashInVnd),
        lineValue: cashflowComboScale.scaleValue(pt.cashOutVnd),
        metaLabel: `Thu: ${formatVnd(pt.cashInVnd)} · Chi: ${formatVnd(pt.cashOutVnd)} · Ròng: ${formatVnd(pt.netCashflowVnd)}`,
      })),
    [series, cashflowComboScale],
  );

  const visibleBreakdown = useMemo(
    () =>
      breakdown.filter((b) => !(costRedacted && b.kind === 'PAYABLE')),
    [breakdown, costRedacted],
  );

  const donutScale = useMemo(() => {
    const total = visibleBreakdown.reduce(
      (sum, item) => sum + Math.max(0, item.amountVnd),
      0,
    );
    return scaleDonutVndUnit(total);
  }, [visibleBreakdown]);

  const donutSegments = useMemo<LiveDonutSegment[]>(
    () =>
      visibleBreakdown
        .filter((item) => item.amountVnd > 0)
        .map((item) => ({
          id: item.kind,
          label: sanitizeRetailDisplayText(item.label),
          value: Math.max(
            0,
            Math.round(item.amountVnd / donutScale.divisor),
          ),
          sharePct: Math.round(item.sharePct),
          color:
            item.kind === 'IN'
              ? '#15803D'
              : item.kind === 'OUT'
                ? '#C81E1E'
                : '#B45309',
          unitLabel: donutScale.unitLabel,
        })),
    [visibleBreakdown, donutScale],
  );

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      if (costRedacted && entry.kind === 'PAYABLE') {
        return false;
      }
      if (kindFilter !== 'ALL' && entry.kind !== kindFilter) {
        return false;
      }
      if (q) {
        const hay = [
          entry.code,
          sanitizeRetailDisplayText(entry.title),
          sanitizeRetailDisplayText(entry.category),
          entry.referenceCode ?? '',
          formatCashflowPaymentMethodVi(entry.paymentMethod),
          formatCashflowSourceVi(entry.source),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [entries, costRedacted, kindFilter, searchQuery]);

  const ledgerPag = usePagination(filteredEntries, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [granularity, year, days, kindFilter, searchQuery],
  });

  const handleExportCsv = () => {
    const dateStamp = currentVnToday.replace(/-/g, '');
    const headers = [
      'Mã chứng từ',
      'Thời gian phát sinh',
      'Loại dòng tiền',
      'Nguồn giao dịch',
      'Hạng mục',
      'Nội dung diễn giải',
      'Phương thức thanh toán',
      'Mã tham chiếu',
      'Số tiền (VND)',
      'Trạng thái',
    ];
    const rows = filteredEntries.map((entry) => [
      entry.code,
      formatDateTimeVi(entry.occurredAt),
      formatCashflowKindBadgeVi(entry.kind).label,
      formatCashflowSourceVi(entry.source),
      sanitizeRetailDisplayText(entry.category),
      sanitizeRetailDisplayText(entry.title),
      formatCashflowPaymentMethodVi(entry.paymentMethod),
      entry.referenceCode ?? '',
      entry.kind === 'OUT' ? -Math.abs(entry.amountVnd) : entry.amountVnd,
      sanitizeRetailDisplayText(entry.statusLabel),
    ]);
    downloadUtf8BomCsv(
      `tryvibe-so-quy-thu-chi-${granularity}-${dateStamp}.csv`,
      headers,
      rows,
    );
    emitPortalToast({
      kind: 'success',
      title: 'ĐÃ XUẤT SỔ QUỸ THU CHI CSV',
      message: `Đã xuất ${rows.length} dòng chứng từ thu chi chuẩn tiếng Việt.`,
    });
  };

  const handleOpenVoucherDrawer = () => {
    setDrawerError(null);
    setDraft((prev) => ({
      ...prev,
      occurredDate: prev.occurredDate || currentVnToday,
    }));
    setDrawerOpen(true);
  };

  const handleSubmitVoucher = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setDrawerError(null);
    const checked = buildValidatedCashflowVoucherPayload(draft);
    if (!checked.ok) {
      setDrawerError(checked.error);
      return;
    }

    setSubmittingVoucher(true);
    const res = await adminFetch<unknown>(
      '/api/v1/admin/reports/cashflow-vouchers',
      {
        method: 'POST',
        body: JSON.stringify(checked.payload),
      },
    );
    setSubmittingVoucher(false);

    if (res.ok) {
      emitPortalToast({
        kind: 'success',
        title:
          checked.payload.direction === 'IN'
            ? 'ĐÃ LẬP PHIẾU THU SỔ QUỸ'
            : 'ĐÃ LẬP PHIẾU CHI SỔ QUỸ',
        message: `Đã ghi nhận ${checked.payload.direction === 'IN' ? 'phiếu thu' : 'phiếu chi'} ${formatVnd(checked.payload.amountVnd)} vào sổ quỹ.`,
      });
      setDrawerOpen(false);
      setDraft({
        direction: 'OUT',
        category: CASHFLOW_VOUCHER_CATEGORIES[0],
        amountRaw: '',
        paymentMethod: 'VIETQR',
        occurredDate: currentVnToday,
        referenceCode: '',
        title: '',
        note: '',
      });
      await loadCashflowLedger(false);
    } else {
      setDrawerError(
        res.error?.message ||
          'Không thể lưu phiếu Thu / Chi lúc này. Vui lòng kiểm tra dữ liệu và quyền hạn.',
      );
    }
  };

  const handleDeleteVoucher = async (entry: CashflowLedgerEntryRow) => {
    if (!entry.canDelete || !canManageVouchers) return;
    setDeletingId(entry.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/reports/cashflow-vouchers/${encodeURIComponent(entry.id)}`,
      { method: 'DELETE' },
    );
    setDeletingId(null);
    if (res.ok) {
      emitPortalToast({
        kind: 'info',
        title: 'ĐÃ XÓA PHIẾU SỔ QUỸ',
        message: `Đã xóa chứng từ ${entry.code} khỏi sổ quỹ.`,
      });
      await loadCashflowLedger(false);
    } else {
      setErrorMessage(
        res.error?.message || `Không thể xóa chứng từ ${entry.code}.`,
      );
    }
  };

  const parsedDraftAmount = useMemo(() => {
    const digits = draft.amountRaw.replace(/[^\d]/g, '');
    return digits ? Number.parseInt(digits, 10) : 0;
  }, [draft.amountRaw]);

  const cardCls = darkMode
    ? 'border-white/10 bg-[#17181C] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = darkMode
    ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = darkMode ? 'text-[#A1A1AA]' : 'text-[var(--adm-text-muted)]';
  const activePillCls = darkMode
    ? 'bg-white text-[#111111] shadow-xs'
    : 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-xs';
  const idlePillCls = darkMode
    ? 'text-[#A1A1AA] hover:text-[#F4F4F5]'
    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]';
  const inputCls = darkMode
    ? 'border-white/15 bg-[#0F1012] text-[#F4F4F5] placeholder:text-[#A1A1AA] focus:border-white'
    : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';

  return (
    <div data-testid="cashflow-ledger-tab" className="space-y-4">
      {/* Compact ~56px Top Header Bar */}
      <section
        className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 ${cardCls}`}
      >
        <div className="min-w-0">
          <h2 className="truncate text-base font-bold tracking-tight">
            Báo cáo Thu Chi &amp; Sổ Quỹ Dòng Tiền
          </h2>
          <p className={`mt-0.5 truncate text-xs ${mutedCls}`}>
            Theo dõi dòng tiền thực thu vào quỹ, thực chi đã tất toán, công nợ chờ chi và lập phiếu thu chi vận hành
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="Khung thời gian báo cáo thu chi"
            className={`inline-flex items-center rounded-full border p-0.5 text-xs ${subCardCls}`}
          >
            {(
              [
                ['day', 'Theo Ngày'],
                ['month', 'Theo Tháng (T01–T12)'],
                ['year', 'Theo Năm'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={granularity === key}
                data-testid={`cashflow-granularity-${key}`}
                onClick={() => setGranularity(key)}
                className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-semibold transition-colors ${
                  granularity === key ? activePillCls : idlePillCls
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {granularity === 'day' ? (
            <select
              aria-label="Số ngày hiển thị sổ quỹ"
              value={days}
              onChange={(e) => setDays(Number(e.target.value) as 7 | 14 | 30)}
              className={`rounded-full border px-3 py-1 text-xs font-medium outline-none ${inputCls}`}
            >
              <option value={7}>7 ngày gần nhất</option>
              <option value={14}>14 ngày gần nhất</option>
              <option value={30}>30 ngày gần nhất</option>
            </select>
          ) : (
            <select
              aria-label="Năm thống kê sổ quỹ"
              value={year}
              onChange={(e) => setYear(Number(e.target.value))}
              className={`rounded-full border px-3 py-1 text-xs font-medium outline-none ${inputCls}`}
            >
              {yearOptions.map((y) => (
                <option key={y} value={y}>
                  Năm {y}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            aria-label="Làm mới sổ quỹ dòng tiền"
            disabled={loading}
            onClick={() => void loadCashflowLedger(true)}
            className={`inline-flex items-center gap-1 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-45 ${subCardCls}`}
          >
            <RefreshIcon size={13} />
          </button>

          <button
            type="button"
            data-testid="btn-export-cashflow-csv"
            onClick={handleExportCsv}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors ${subCardCls}`}
          >
            <DownloadIcon size={13} />
            Xuất sổ quỹ CSV
          </button>

          <button
            type="button"
            data-testid="btn-open-cashflow-voucher-drawer"
            disabled={!canManageVouchers}
            title={
              canManageVouchers
                ? 'Lập phiếu thu hoặc phiếu chi mới vào sổ quỹ'
                : 'Tài khoản hiện tại không có quyền lập phiếu thu chi'
            }
            onClick={handleOpenVoucherDrawer}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-4 py-1.5 text-xs font-semibold transition-opacity hover:opacity-90 disabled:opacity-45 ${activePillCls}`}
          >
            <PlusIcon size={13} />
            Lập phiếu Thu / Chi
          </button>
        </div>
      </section>

      {errorMessage ? (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/35 bg-rose-500/15 px-4 py-2.5 text-xs text-rose-700 dark:text-rose-300"
        >
          {errorMessage}
        </div>
      ) : null}

      {/* 4 Crisp Single-Line KPI Cards */}
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <article className={`rounded-xl border p-4 ${cardCls}`}>
          <div className="flex items-center justify-between gap-2">
            <span className={`truncate text-xs font-medium ${mutedCls}`}>
              Tổng Thực Thu vào quỹ (+)
            </span>
            <span className="shrink-0 whitespace-nowrap rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-emerald-700 dark:text-emerald-300">
              {kpis.cashInCount} chứng từ
            </span>
          </div>
          <p className="mt-2 whitespace-nowrap font-mono text-xl font-bold tabular-nums text-emerald-700 dark:text-emerald-300">
            {formatVnd(kpis.totalCashInVnd)}
          </p>
          <p className={`mt-1 truncate text-[11px] ${mutedCls}`}>
            Tiền bán hàng &amp; phiếu thu đã thực nhận
          </p>
        </article>

        <article className={`rounded-xl border p-4 ${cardCls}`}>
          <div className="flex items-center justify-between gap-2">
            <span className={`truncate text-xs font-medium ${mutedCls}`}>
              Tổng Thực Chi đã tất toán (−)
            </span>
            <span className="shrink-0 whitespace-nowrap rounded-full border border-rose-500/35 bg-rose-500/15 px-2 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-rose-700 dark:text-rose-300">
              {kpis.cashOutCount} phiếu chi
            </span>
          </div>
          <p
            className={`mt-2 whitespace-nowrap font-mono text-xl font-bold tabular-nums ${
              kpis.totalCashOutVnd > 0
                ? 'text-rose-700 dark:text-rose-300'
                : ''
            }`}
          >
            {formatVnd(kpis.totalCashOutVnd)}
          </p>
          <p className={`mt-1 truncate text-[11px] ${mutedCls}`}>
            Hoàn tiền khách, thanh toán xưởng &amp; chi phí vận hành
          </p>
        </article>

        <article className={`rounded-xl border p-4 ${cardCls}`}>
          <div className="flex items-center justify-between gap-2">
            <span className={`truncate text-xs font-medium ${mutedCls}`}>
              Dòng tiền ròng (Thu − Chi)
            </span>
            <span className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 text-[10.5px] font-semibold">
              Cân đối quỹ
            </span>
          </div>
          <p
            className={`mt-2 whitespace-nowrap font-mono text-xl font-bold tabular-nums ${
              kpis.netCashflowVnd >= 0
                ? 'text-emerald-700 dark:text-emerald-300'
                : 'text-rose-700 dark:text-rose-300'
            }`}
          >
            {kpis.netCashflowVnd > 0 ? '+' : ''}
            {formatVnd(kpis.netCashflowVnd)}
          </p>
          <p className={`mt-1 truncate text-[11px] tabular-nums ${mutedCls}`}>
            {kpis.manualVoucherCount} phiếu thu chi sổ quỹ tự lập trong kỳ
          </p>
        </article>

        <article className={`rounded-xl border p-4 ${cardCls}`}>
          <div className="flex items-center justify-between gap-2">
            <span className={`truncate text-xs font-medium ${mutedCls}`}>
              Công nợ xưởng chờ chi
            </span>
            {costRedacted ? (
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 text-[10px] font-medium">
                <ShieldLockIcon size={11} />
                Phân quyền
              </span>
            ) : (
              <span className="shrink-0 whitespace-nowrap rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-amber-800 dark:text-amber-300">
                {kpis.upcomingPayableCount} phiếu
              </span>
            )}
          </div>
          {costRedacted ? (
            <>
              <p className={`mt-2 text-sm font-semibold ${mutedCls}`}>
                Đã ẩn theo phân quyền
              </p>
              <p className={`mt-1 truncate text-[11px] ${mutedCls}`}>
                Chỉ hiển thị dòng tiền bán lẻ và vận hành cửa hàng
              </p>
            </>
          ) : (
            <>
              <p className="mt-2 whitespace-nowrap font-mono text-xl font-bold tabular-nums text-amber-700 dark:text-amber-300">
                {formatVnd(kpis.upcomingPayableVnd)}
              </p>
              <div className="mt-1 flex items-center justify-between gap-2 text-[11px]">
                <span className={`truncate tabular-nums ${mutedCls}`}>
                  {kpis.nextDueDate
                    ? `Hạn gần nhất: ${formatDateTimeVi(kpis.nextDueDate)}`
                    : 'Không có công nợ đến hạn'}
                </span>
                {onNavigateTab && kpis.upcomingPayableCount > 0 ? (
                  <button
                    type="button"
                    onClick={() => onNavigateTab('suppliers-payables')}
                    className="shrink-0 whitespace-nowrap font-semibold text-blue-700 hover:underline dark:text-blue-300"
                  >
                    Tất toán
                  </button>
                ) : null}
              </div>
            </>
          )}
        </article>
      </section>

      {/* Main Chart Grid (8 / 4) */}
      <section className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <div className={`rounded-xl border p-4 xl:col-span-8 ${cardCls}`}>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold">
                Biểu đồ Đối chiếu Thực Thu (+) &amp; Thực Chi (−)
              </h3>
              <p className={`text-xs ${mutedCls}`}>
                Thực thu:{' '}
                <strong className="font-mono tabular-nums text-emerald-700 dark:text-emerald-300">
                  {formatVnd(kpis.totalCashInVnd)}
                </strong>{' '}
                · Thực chi:{' '}
                <strong className="font-mono tabular-nums text-rose-700 dark:text-rose-300">
                  {formatVnd(kpis.totalCashOutVnd)}
                </strong>{' '}
                · Dòng tiền ròng:{' '}
                <strong className="font-mono tabular-nums">
                  {formatVnd(kpis.netCashflowVnd)}
                </strong>
              </p>
            </div>
          </div>

          <LiveComboAreaBarChart
            points={chartPoints}
            barLabel={`Thực Thu vào quỹ (${cashflowComboScale.unitLabel})`}
            lineLabel={`Thực Chi đã tất toán (${cashflowComboScale.unitLabel})`}
            formatBarValue={cashflowComboScale.formatValue}
            formatLineValue={cashflowComboScale.formatValue}
            isDark={darkMode}
            emptyText="Chưa có giao dịch thu chi nào phát sinh trong kỳ đã chọn."
          />
        </div>

        <div className={`rounded-xl border p-4 xl:col-span-4 ${cardCls}`}>
          <div className="mb-3 flex items-start justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold">Cơ cấu Thu · Chi · Công nợ</h3>
              <p className={`text-xs ${mutedCls}`}>
                Bấm vào từng nhóm để lọc sổ quỹ chi tiết bên dưới
              </p>
            </div>
            {kindFilter !== 'ALL' ? (
              <button
                type="button"
                onClick={() => setKindFilter('ALL')}
                className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10.5px] font-medium"
              >
                Xem tất cả
              </button>
            ) : null}
          </div>

          <LiveDonutBreakdownChart
            segments={donutSegments}
            centerLabel="TỔNG QUỸ"
            centerUnit={donutScale.unitLabel}
            size={148}
            className="!grid-cols-1"
            isDark={darkMode}
            onSelectSegment={(seg) => {
              const nextKind = seg.id as CashflowEntryKind;
              setKindFilter((prev) => (prev === nextKind ? 'ALL' : nextKind));
            }}
            emptyText="Chưa phát sinh khoản thu chi hoặc công nợ trong kỳ."
          />
        </div>
      </section>

      {/* Bottom Unified Cashflow & Payable Vouchers Table */}
      <section className={`overflow-hidden rounded-xl border ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
          <div>
            <h3 className="text-sm font-bold">
              Sổ Quỹ Thu Chi &amp; Chứng Từ Công Nợ ({filteredEntries.length})
            </h3>
            <p className={`text-xs ${mutedCls}`}>
              Hợp nhất tiền thu đơn bán hàng, hoàn tiền khách, tất toán xưởng và phiếu thu chi vận hành
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <SearchIcon
                size={13}
                className={`pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 ${mutedCls}`}
              />
              <input
                type="search"
                data-testid="cashflow-ledger-search-input"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Tìm mã phiếu, diễn giải, đơn tham chiếu..."
                className={`w-64 rounded-full border py-1.5 pr-3.5 pl-8 text-xs outline-none ${inputCls}`}
              />
            </div>

            <div className="flex flex-wrap gap-1">
              {(
                [
                  ['ALL', 'Tất cả'],
                  ['IN', 'Đã thực thu (+)'],
                  ['OUT', 'Đã thực chi (−)'],
                  ...(!costRedacted
                    ? ([['PAYABLE', 'Công nợ chờ chi']] as const)
                    : []),
                ] as const
              ).map(([filterKey, label]) => (
                <button
                  key={filterKey}
                  type="button"
                  data-testid={`cashflow-filter-${filterKey.toLowerCase()}`}
                  onClick={() => setKindFilter(filterKey)}
                  className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                    kindFilter === filterKey
                      ? activePillCls
                      : `border ${subCardCls}`
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="overflow-x-auto w-full">
          <table className="w-full text-left text-xs">
            <thead
              className={`border-b border-[var(--adm-border)] text-[10px] uppercase tracking-[0.1em] ${
                darkMode
                  ? 'bg-[#202227] text-[#A1A1AA]'
                  : 'bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
              }`}
            >
              <tr>
                <th className="whitespace-nowrap px-3 py-2.5">Mã chứng từ</th>
                <th className="whitespace-nowrap px-3 py-2.5">Thời gian</th>
                <th className="whitespace-nowrap px-3 py-2.5">
                  Loại &amp; Hạng mục
                </th>
                <th className="px-3 py-2.5">Nội dung diễn giải</th>
                <th className="whitespace-nowrap px-3 py-2.5">Phương thức</th>
                <th className="whitespace-nowrap px-3 py-2.5 text-right">
                  Số tiền
                </th>
                <th className="whitespace-nowrap px-3 py-2.5 text-right">
                  Trạng thái
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--adm-border)]">
              {ledgerPag.paginatedItems.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className={`px-6 py-10 text-center text-xs ${mutedCls}`}
                  >
                    {loading
                      ? 'Đang tải sổ quỹ thu chi và chứng từ...'
                      : 'Chưa có chứng từ thu chi nào khớp bộ lọc trong kỳ.'}
                  </td>
                </tr>
              ) : (
                ledgerPag.paginatedItems.map((entry) => {
                  const kindMeta = formatCashflowKindBadgeVi(entry.kind);
                  const cleanTitle = sanitizeRetailDisplayText(entry.title);
                  const cleanCategory = sanitizeRetailDisplayText(
                    entry.category,
                  );
                  const cleanStatus = sanitizeRetailDisplayText(
                    entry.statusLabel,
                  );
                  return (
                    <tr
                      key={`${entry.source}-${entry.id}`}
                      className={
                        darkMode
                          ? 'hover:bg-[#272930]'
                          : 'hover:bg-[var(--adm-surface-subtle)]'
                      }
                    >
                      <td className="whitespace-nowrap px-3 py-2.5 align-top font-mono font-bold tabular-nums">
                        {entry.code}
                      </td>

                      <td className="whitespace-nowrap px-3 py-2.5 align-top font-mono text-[11px] tabular-nums">
                        <p>{formatDateTimeVi(entry.occurredAt)}</p>
                        {entry.dueDate ? (
                          <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                            Hạn: {formatDateTimeVi(entry.dueDate)}
                          </p>
                        ) : null}
                      </td>

                      <td className="whitespace-nowrap px-3 py-2.5 align-top">
                        <span
                          className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold tabular-nums ${kindMeta.cls}`}
                        >
                          {kindMeta.label}
                        </span>
                        <p
                          className={`mt-1 max-w-[170px] truncate text-[10.5px] ${mutedCls}`}
                          title={`${cleanCategory} · ${formatCashflowSourceVi(entry.source)}`}
                        >
                          {cleanCategory || formatCashflowSourceVi(entry.source)}
                        </p>
                      </td>

                      <td className="px-3 py-2.5 align-top">
                        <p
                          className="max-w-[230px] truncate font-medium"
                          title={cleanTitle}
                        >
                          {cleanTitle}
                        </p>
                        {entry.referenceCode ? (
                          <p
                            className={`mt-0.5 max-w-[230px] truncate font-mono text-[10.5px] tabular-nums ${mutedCls}`}
                            title={`Tham chiếu: ${entry.referenceCode}`}
                          >
                            Tham chiếu: {entry.referenceCode}
                          </p>
                        ) : null}
                      </td>

                      <td className="whitespace-nowrap px-3 py-2.5 align-top text-[11px]">
                        {formatCashflowPaymentMethodVi(entry.paymentMethod)}
                      </td>

                      <td
                        className={`whitespace-nowrap px-3 py-2.5 text-right align-top font-mono text-xs font-bold tabular-nums ${kindMeta.amountCls}`}
                      >
                        {kindMeta.prefix}
                        {formatVnd(entry.amountVnd)}
                      </td>

                      <td className="whitespace-nowrap px-3 py-2.5 text-right align-top">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <span className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 text-[10px] font-medium tabular-nums">
                            {cleanStatus || 'Đã ghi sổ'}
                          </span>
                          {entry.canDelete && canManageVouchers ? (
                            <button
                              type="button"
                              aria-label={`Xóa chứng từ ${entry.code}`}
                              title={`Xóa phiếu tự lập ${entry.code}`}
                              data-testid={`btn-delete-cashflow-voucher-${entry.id}`}
                              disabled={deletingId === entry.id}
                              onClick={() => void handleDeleteVoucher(entry)}
                              className="inline-flex items-center justify-center rounded-lg border border-rose-500/35 bg-rose-500/12 p-1 text-rose-700 transition-colors hover:bg-rose-600 hover:text-white disabled:opacity-45 dark:text-rose-300"
                            >
                              <TrashIcon size={13} />
                            </button>
                          ) : null}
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
          page={ledgerPag.page}
          pageSize={ledgerPag.pageSize}
          totalItems={ledgerPag.totalItems}
          onPageChange={ledgerPag.setPage}
          onPageSizeChange={ledgerPag.setPageSize}
          pageSizeOptions={ledgerPag.pageSizeOptions}
          itemLabel="dòng chứng từ sổ quỹ"
          loading={loading}
        />
      </section>

      {/* Slide-Over Drawer: + Lập phiếu Thu / Chi (Closed on mount) */}
      <AdminModalShell
        open={drawerOpen}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Lập phiếu Thu hoặc Chi sổ quỹ"
        testId="cashflow-voucher-create-drawer"
        maxWidthClassName="max-w-lg"
        eyebrow=""
        title="Lập phiếu Thu / Chi sổ quỹ"
        error={drawerError}
        errorTestId="cashflow-voucher-drawer-error"
        onClose={() => setDrawerOpen(false)}
        onSubmit={handleSubmitVoucher}
        cancelLabel="Hủy"
        submitLabel="Lưu phiếu Thu / Chi"
        submittingLabel="Đang lưu phiếu..."
        submitting={submittingVoucher}
        submitTestId="btn-submit-cashflow-voucher"
      >
        <div className="space-y-4 text-xs">
          <div>
            <label
              htmlFor="cf-voucher-direction"
              className="block font-semibold"
            >
              Loại chứng từ *
            </label>
            <select
              id="cf-voucher-direction"
              data-testid="cf-voucher-direction-select"
              value={draft.direction}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  direction: e.target.value as 'IN' | 'OUT',
                  category:
                    e.target.value === 'IN'
                      ? 'Khoản thu vận hành khác'
                      : CASHFLOW_VOUCHER_CATEGORIES[0],
                }))
              }
              className={`mt-1.5 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              <option value="OUT">Phiếu Chi tiền ra (−)</option>
              <option value="IN">Phiếu Thu tiền vào (+)</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="cf-voucher-category"
              className="block font-semibold"
            >
              Nhóm hạng mục Thu / Chi *
            </label>
            <select
              id="cf-voucher-category"
              data-testid="cf-voucher-category-select"
              value={draft.category}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, category: e.target.value }))
              }
              className={`mt-1.5 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              {CASHFLOW_VOUCHER_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="cf-voucher-amount"
                className="block font-semibold"
              >
                Số tiền (VND) *
              </label>
              <input
                id="cf-voucher-amount"
                type="number"
                inputMode="numeric"
                min={1000}
                max={50_000_000_000}
                step={1000}
                required
                data-testid="cf-voucher-amount-input"
                value={draft.amountRaw}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, amountRaw: e.target.value }))
                }
                placeholder="VD: 2500000"
                className={`mt-1.5 w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
              />
              {parsedDraftAmount > 0 ? (
                <p className={`mt-1 font-mono text-[11px] tabular-nums ${mutedCls}`}>
                  Bằng số: {formatVnd(parsedDraftAmount)}
                </p>
              ) : null}
            </div>

            <div>
              <label
                htmlFor="cf-voucher-payment-method"
                className="block font-semibold"
              >
                Phương thức thanh toán *
              </label>
              <select
                id="cf-voucher-payment-method"
                data-testid="cf-voucher-payment-method-select"
                value={draft.paymentMethod}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    paymentMethod: e.target.value,
                  }))
                }
                className={`mt-1.5 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              >
                {CASHFLOW_VOUCHER_PAYMENT_METHODS.map((pm) => (
                  <option key={pm.code} value={pm.code}>
                    {pm.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="cf-voucher-date" className="block font-semibold">
                Ngày hạch toán *
              </label>
              <input
                id="cf-voucher-date"
                type="date"
                required
                data-testid="cf-voucher-date-input"
                value={draft.occurredDate}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    occurredDate: e.target.value,
                  }))
                }
                className={`mt-1.5 w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
              />
            </div>

            <div>
              <label htmlFor="cf-voucher-ref" className="block font-semibold">
                Mã tham chiếu đơn / phiếu nhập
              </label>
              <input
                id="cf-voucher-ref"
                type="text"
                maxLength={80}
                data-testid="cf-voucher-ref-input"
                value={draft.referenceCode}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    referenceCode: e.target.value,
                  }))
                }
                placeholder="VD: PO-2026-001 hoặc ORD-..."
                className={`mt-1.5 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
              />
            </div>
          </div>

          <div>
            <label htmlFor="cf-voucher-title" className="block font-semibold">
              Nội dung diễn giải *
            </label>
            <input
              id="cf-voucher-title"
              type="text"
              required
              minLength={2}
              maxLength={280}
              data-testid="cf-voucher-title-input"
              value={draft.title}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, title: e.target.value }))
              }
              placeholder="VD: Thanh toán tiền thuê mặt bằng cửa hàng tháng 12"
              className={`mt-1.5 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
          </div>

          <div>
            <label htmlFor="cf-voucher-note" className="block font-semibold">
              Ghi chú bổ sung
            </label>
            <textarea
              id="cf-voucher-note"
              rows={3}
              data-testid="cf-voucher-note-input"
              value={draft.note}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, note: e.target.value }))
              }
              placeholder="Ghi chú người nhận, số hóa đơn hoặc biên nhận đính kèm..."
              className={`mt-1.5 w-full rounded-xl border p-3 text-xs outline-none ${inputCls}`}
            />
          </div>
        </div>
      </AdminModalShell>
    </div>
  );
}
