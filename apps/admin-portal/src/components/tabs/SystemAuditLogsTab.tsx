'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Permission,
  Role,
  type AuditChainVerifyResultDto,
  type AuditLogDto,
  type NotificationLogDto,
} from '@atelier/contracts';
import { AdminModalShell } from '@/components/AdminModalShell';
import {
  AlertTriangleIcon,
  CheckCircleIcon,
  HistoryIcon,
  RefreshIcon,
  SearchIcon,
  ShieldLockIcon,
} from '@/components/AdminIcons';
import { PaginationBar } from '@/components/PaginationBar';
import { emitPortalToast } from '@/components/PortalToastBanner';
import { usePagination } from '@/hooks/usePagination';
import { consumeAdminNavigateIntent } from '@/lib/admin-cross-tab-intent';
import {
  asNullableStr,
  asRecord,
  formatDateTimeVi,
  formatVnd,
} from '@/lib/admin-format';
import {
  adminFetch,
  buildQueryString,
  extractPaginatedList,
  hasAdminPermission,
  type PaginationMeta,
} from '@/lib/api-client';
import {
  AUDIT_MODULE_FILTER_PILLS,
  formatAuditActorLabelVi,
  formatAuditFieldKeyVi,
  formatAuditFieldValueVi,
  formatBankWebhookProviderVi,
  formatBankWebhookStatusVi,
  formatNotificationChannelVi,
  formatNotificationStatusVi,
  formatNotificationTemplateVi,
  translateAuditLogEntryVi,
  type AuditModuleFilterKey,
} from '@/lib/audit-log-labels-vi';

const DEFAULT_VERIFY_CHAIN_LIMIT = 2000;

export type AuditStreamMode = 'ADMIN_ACTIONS' | 'CUSTOMER_NOTIFICATIONS' | 'BANK_WEBHOOKS';

export interface SystemAuditLogsTabProps {
  roles?: readonly Role[];
  mfaVerified?: boolean;
  darkMode?: boolean;
  initialStream?: AuditStreamMode;
}

interface ExtendedAuditLog extends AuditLogDto {
  beforeJsonb?: Record<string, unknown> | null;
  afterJsonb?: Record<string, unknown> | null;
  chainSeq?: number | null;
  prevHash?: string | null;
  entryHash?: string | null;
  chain_seq?: number | null;
  prev_hash?: string | null;
  entry_hash?: string | null;
}

interface BankWebhookLogItem {
  id: string;
  provider: string;
  eventId: string;
  orderCode: string | null;
  amountVnd: number | null;
  signatureValid: boolean;
  status: string;
  occurredAt: string | null;
  payload: Record<string, unknown> | null;
}

function normalizeAuditChainVerifyResult(
  raw: unknown,
): AuditChainVerifyResultDto | null {
  const r = asRecord(raw);
  if (!r || typeof r.valid !== 'boolean') return null;

  const toNonNegInt = (val: unknown): number => {
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
  };
  const toNullableInt = (val: unknown): number | null => {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? Math.round(n) : null;
  };

  return {
    valid: r.valid,
    checkedCount: toNonNegInt(r.checkedCount ?? r.checked_count),
    legacyUnchainedCount: toNonNegInt(
      r.legacyUnchainedCount ?? r.legacy_unchained_count,
    ),
    headSeq: toNonNegInt(r.headSeq ?? r.head_seq),
    headHash: String(r.headHash ?? r.head_hash ?? ''),
    firstBrokenSeq: toNullableInt(r.firstBrokenSeq ?? r.first_broken_seq),
    firstBrokenId: asNullableStr(r.firstBrokenId ?? r.first_broken_id),
    brokenReason: asNullableStr(r.brokenReason ?? r.broken_reason),
    verifiedAt:
      asNullableStr(r.verifiedAt ?? r.verified_at) ?? new Date().toISOString(),
  };
}

function normalizeBankWebhookRow(raw: unknown): BankWebhookLogItem {
  const rec = asRecord(raw) ?? {};
  const payloadRaw =
    rec.payload ?? rec.rawPayload ?? rec.payloadJsonb ?? rec.payloadSummary ?? null;
  let parsedPayload: Record<string, unknown> | null = null;
  if (payloadRaw && typeof payloadRaw === 'object' && !Array.isArray(payloadRaw)) {
    parsedPayload = payloadRaw as Record<string, unknown>;
  } else if (typeof payloadRaw === 'string') {
    try {
      const p = JSON.parse(payloadRaw) as unknown;
      parsedPayload = asRecord(p) ?? { noiDung: payloadRaw };
    } catch {
      parsedPayload = { noiDung: payloadRaw };
    }
  }

  const sigValid =
    typeof rec.signatureValid === 'boolean'
      ? rec.signatureValid
      : typeof rec.hmacValid === 'boolean'
        ? rec.hmacValid
        : typeof rec.signatureVerified === 'boolean'
          ? rec.signatureVerified
          : true;

  const rawAmt = Number(
    rec.amountVnd ??
      parsedPayload?.transferAmount ??
      parsedPayload?.amountVnd ??
      parsedPayload?.amount ??
      NaN,
  );

  return {
    id: String(rec.id ?? rec.eventId ?? rec.providerEventId ?? ''),
    provider: String(rec.provider ?? 'VIETQR').toUpperCase(),
    eventId: String(rec.eventId ?? rec.providerEventId ?? rec.id ?? '—'),
    orderCode:
      asNullableStr(rec.orderCode) ?? asNullableStr(parsedPayload?.orderCode),
    amountVnd: Number.isFinite(rawAmt) && rawAmt > 0 ? Math.round(rawAmt) : null,
    signatureValid: sigValid,
    status: String(rec.status ?? 'PROCESSED').toUpperCase(),
    occurredAt:
      asNullableStr(rec.processedAt) ??
      asNullableStr(rec.receivedAt) ??
      asNullableStr(rec.createdAt),
    payload: parsedPayload,
  };
}

function getAuditDiffRecords(log: ExtendedAuditLog): {
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
} {
  const meta = asRecord(log.metadata);
  const before =
    asRecord(log.beforeJsonb) ??
    asRecord(meta?.beforeJsonb) ??
    asRecord(meta?.before);
  const after =
    asRecord(log.afterJsonb) ??
    asRecord(meta?.afterJsonb) ??
    asRecord(meta?.after) ??
    meta;
  return { before, after };
}

function extractReadableReferenceLabel(log: ExtendedAuditLog): string | null {
  const { after, before } = getAuditDiffRecords(log);
  const candidates = [
    after?.orderCode,
    after?.poNumber,
    after?.grnNumber,
    after?.transferCode,
    after?.proposalCode,
    after?.receiptNumber,
    after?.productName,
    after?.email,
    before?.orderCode,
    before?.email,
  ];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim().length > 0) {
      return cand.trim();
    }
  }
  const resId = String(log.resourceId ?? '').trim();
  if (
    resId &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(resId) &&
    resId.length <= 36
  ) {
    return resId;
  }
  return null;
}

export function SystemAuditLogsTab({
  roles = [],
  darkMode = false,
  initialStream = 'ADMIN_ACTIONS',
}: SystemAuditLogsTabProps) {
  const [stream, setStream] = useState<AuditStreamMode>(initialStream);
  const [moduleFilter, setModuleFilter] = useState<AuditModuleFilterKey>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  // Stream 1: Admin Audit Logs (loads up to 200 rows per fetch so Vietnamese module pills filter smoothly, with server-backed total)
  const [auditLogs, setAuditLogs] = useState<ExtendedAuditLog[]>([]);
  const [auditLoading, setAuditLoading] = useState(true);
  const [selectedAuditLog, setSelectedAuditLog] =
    useState<ExtendedAuditLog | null>(null);

  // SHA-256 Chain Verification
  const [chainVerifying, setChainVerifying] = useState(false);
  const [chainResult, setChainResult] =
    useState<AuditChainVerifyResultDto | null>(null);
  const [chainError, setChainError] = useState<string | null>(null);

  // Stream 2: Notification Logs (Email / Zalo ZNS)
  const [notifLogs, setNotifLogs] = useState<NotificationLogDto[]>([]);
  const [notifPagination, setNotifPagination] = useState<PaginationMeta>({
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 1,
  });
  const [notifPage, setNotifPage] = useState(1);
  const [notifLimit, setNotifLimit] = useState(20);
  const [notifLoading, setNotifLoading] = useState(false);
  const [selectedNotif, setSelectedNotif] = useState<NotificationLogDto | null>(
    null,
  );

  // Stream 3: Bank Webhooks
  const [webhooks, setWebhooks] = useState<BankWebhookLogItem[]>([]);
  const [whPagination, setWhPagination] = useState<PaginationMeta>({
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 1,
  });
  const [whPage, setWhPage] = useState(1);
  const [whLimit, setWhLimit] = useState(20);
  const [whLoading, setWhLoading] = useState(false);
  const [selectedWebhook, setSelectedWebhook] =
    useState<BankWebhookLogItem | null>(null);

  const canReadBankWebhooks =
    roles.includes(Role.SUPER_ADMIN) ||
    roles.includes(Role.ORDER_STAFF) ||
    hasAdminPermission(roles, Permission.ORDER_READ) ||
    hasAdminPermission(roles, Permission.EINVOICE_READ);

  useEffect(() => {
    setStream(initialStream);
  }, [initialStream]);

  // Consume cross-tab intent (e.g. legacy payments?sub=webhooks or customers?sub=notifications)
  useEffect(() => {
    const intent = consumeAdminNavigateIntent('audit-logs');
    if (!intent) return;
    const sub = (intent.subTab ?? '').trim().toLowerCase();
    if (sub === 'webhooks') {
      setStream('BANK_WEBHOOKS');
    } else if (sub === 'notifications') {
      setStream('CUSTOMER_NOTIFICATIONS');
    }
    const q = intent.orderCode || intent.search || intent.searchQuery || '';
    if (q) setSearchQuery(q);
  }, []);

  const loadAuditLogs = useCallback(async () => {
    setAuditLoading(true);
    const qs = buildQueryString({
      page: 1,
      limit: 200,
      from: fromDate ? `${fromDate}T00:00:00.000Z` : undefined,
      to: toDate ? `${toDate}T23:59:59.999Z` : undefined,
    });
    const res = await adminFetch<unknown>(`/api/v1/admin/audit-logs${qs}`);
    if (res.ok) {
      const parsed = extractPaginatedList<ExtendedAuditLog>(
        res.data,
        ['items', 'logs', 'list'],
        200,
      );
      setAuditLogs(parsed.items);
    }
    setAuditLoading(false);
  }, [fromDate, toDate]);

  const loadNotificationLogs = useCallback(async () => {
    setNotifLoading(true);
    const qs = buildQueryString({
      page: notifPage,
      limit: notifLimit,
      q: searchQuery.trim() || undefined,
    });
    const res = await adminFetch<unknown>(
      `/api/v1/admin/notifications/logs${qs}`,
    );
    if (res.ok) {
      const parsed = extractPaginatedList<NotificationLogDto>(
        res.data,
        ['items', 'logs', 'notifications', 'list'],
        notifLimit,
      );
      setNotifLogs(parsed.items);
      setNotifPagination(parsed.pagination);
      if (notifPage > parsed.pagination.totalPages && parsed.pagination.totalPages >= 1) {
        setNotifPage(parsed.pagination.totalPages);
      }
    }
    setNotifLoading(false);
  }, [notifLimit, notifPage, searchQuery]);

  const loadBankWebhooks = useCallback(async () => {
    if (!canReadBankWebhooks) return;
    setWhLoading(true);
    const qs = buildQueryString({
      page: whPage,
      limit: whLimit,
      orderCode: searchQuery.trim() || undefined,
    });
    const res = await adminFetch<unknown>(
      `/api/v1/admin/payments/webhooks${qs}`,
    );
    if (res.ok) {
      const parsed = extractPaginatedList<Record<string, unknown>>(
        res.data,
        ['items', 'webhooks', 'logs', 'list'],
        whLimit,
      );
      setWebhooks(parsed.items.map(normalizeBankWebhookRow));
      setWhPagination(parsed.pagination);
      if (whPage > parsed.pagination.totalPages && parsed.pagination.totalPages >= 1) {
        setWhPage(parsed.pagination.totalPages);
      }
    }
    setWhLoading(false);
  }, [canReadBankWebhooks, searchQuery, whLimit, whPage]);

  useEffect(() => {
    if (stream === 'ADMIN_ACTIONS') {
      void loadAuditLogs();
    } else if (stream === 'CUSTOMER_NOTIFICATIONS') {
      void loadNotificationLogs();
    } else {
      void loadBankWebhooks();
    }
  }, [stream, loadAuditLogs, loadNotificationLogs, loadBankWebhooks]);

  const handleVerifyAuditChain = useCallback(async () => {
    setChainVerifying(true);
    setChainError(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/audit-logs/verify-chain?limit=${DEFAULT_VERIFY_CHAIN_LIMIT}`,
    );
    setChainVerifying(false);

    if (res.ok && res.data) {
      const parsed = normalizeAuditChainVerifyResult(res.data);
      if (parsed) {
        setChainResult(parsed);
        emitPortalToast({
          kind: parsed.valid ? 'success' : 'error',
          title: parsed.valid
            ? 'DỮ LIỆU NHẬT KÝ TOÀN VẸN'
            : 'CẢNH BÁO SAI LỆCH DỮ LIỆU NHẬT KÝ',
          message: parsed.valid
            ? `Đã kiểm tra ${parsed.checkedCount.toLocaleString('vi-VN')} thao tác gần nhất — toàn bộ bản ghi nguyên vẹn, không bị chỉnh sửa.`
            : `Phát hiện dấu hiệu bất thường tại bản ghi thứ #${parsed.firstBrokenSeq ?? '?'}.`,
        });
        return;
      }
    }

    setChainResult(null);
    const errMsg =
      res.error?.message ||
      'Không thể kiểm tra toàn vẹn dữ liệu lúc này (cần quyền tra cứu nhật ký và xác thực bảo mật 2 lớp).';
    setChainError(errMsg);
    emitPortalToast({
      kind: 'error',
      title: 'CHƯA KIỂM TRA ĐƯỢC TOÀN VẸN',
      message: errMsg,
    });
  }, []);

  const enrichedAuditRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return auditLogs
      .map((log) => {
        const translated = translateAuditLogEntryVi({
          action: log.action,
          resourceType: log.resourceType,
        });
        const actor = formatAuditActorLabelVi({
          actorType: log.actorType,
          actorEmail: log.actorEmail,
        });
        const refLabel = extractReadableReferenceLabel(log);
        return {
          log,
          translated,
          actor,
          refLabel,
        };
      })
      .filter((row) => {
        if (
          moduleFilter !== 'ALL' &&
          row.translated.moduleCategory !== moduleFilter
        ) {
          return false;
        }
        if (!q) return true;
        const haystack = [
          row.translated.titleVi,
          row.translated.moduleLabelVi,
          row.translated.resourceLabelVi,
          row.actor.primaryVi,
          row.refLabel ?? '',
          row.log.action ?? '',
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(q);
      });
  }, [auditLogs, moduleFilter, searchQuery]);

  const auditPag = usePagination(enrichedAuditRows, {
    defaultPageSize: 20,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [moduleFilter, searchQuery, fromDate, toDate, stream],
  });

  const handleRefreshActiveStream = () => {
    if (stream === 'ADMIN_ACTIONS') void loadAuditLogs();
    else if (stream === 'CUSTOMER_NOTIFICATIONS') void loadNotificationLogs();
    else void loadBankWebhooks();
  };

  const selectedAuditDiffRows = useMemo(() => {
    if (!selectedAuditLog) return [];
    const { before, after } = getAuditDiffRecords(selectedAuditLog);
    const allKeys = Array.from(
      new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]),
    ).filter(
      (k) =>
        k !== 'beforeJsonb' &&
        k !== 'afterJsonb' &&
        k !== 'before' &&
        k !== 'after',
    );
    return allKeys.map((key) => ({
      key,
      labelVi: formatAuditFieldKeyVi(key),
      beforeText:
        before && key in before
          ? formatAuditFieldValueVi(before[key], key)
          : '—',
      afterText:
        after && key in after
          ? formatAuditFieldValueVi(after[key], key)
          : '—',
      changed:
        Boolean(before && after) &&
        JSON.stringify(before?.[key]) !== JSON.stringify(after?.[key]),
    }));
  }, [selectedAuditLog]);

  return (
    <div data-testid="system-audit-logs-tab" className="space-y-4">
      {/* Top Single-Row Stream Header + Integrity Check Button */}
      <header className="flex min-h-[56px] flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] px-5 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <HistoryIcon size={18} className="text-[var(--adm-text)]" />
            <h2 className="text-base font-semibold tracking-tight text-[var(--adm-text)]">
              Nhật ký Hoạt động Hệ thống
            </h2>
          </div>

          <div
            role="tablist"
            aria-label="Nguồn nhật ký hệ thống"
            className="inline-flex flex-wrap items-center gap-1 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-0.5"
          >
            {(
              [
                ['ADMIN_ACTIONS', 'Thao tác quản trị'],
                ['CUSTOMER_NOTIFICATIONS', 'Tin nhắn & Email gửi khách'],
                ...(canReadBankWebhooks
                  ? ([['BANK_WEBHOOKS', 'Tín hiệu Ngân hàng']] as const)
                  : []),
              ] as const
            ).map(([key, label]) => {
              const active = stream === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`audit-stream-${key}`}
                  onClick={() => setStream(key)}
                  className={`whitespace-nowrap rounded-full px-3.5 py-1 text-xs font-semibold transition-colors ${
                    active
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {stream === 'ADMIN_ACTIONS' ? (
            <button
              type="button"
              data-testid="audit-verify-chain-btn"
              disabled={chainVerifying}
              onClick={() => void handleVerifyAuditChain()}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:border-[var(--adm-text)] disabled:opacity-50"
            >
              <ShieldLockIcon size={14} />
              <span>
                {chainVerifying
                  ? 'Đang kiểm tra toàn vẹn...'
                  : 'Kiểm tra toàn vẹn dữ liệu'}
              </span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={handleRefreshActiveStream}
            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
          >
            <RefreshIcon size={13} />
            <span>Làm mới</span>
          </button>
        </div>
      </header>

      {/* Integrity Check Result Banner */}
      {chainError ? (
        <div
          data-testid="audit-verify-chain-error-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-rose-500/35 bg-rose-500/15 px-4 py-3 text-xs text-rose-800 dark:text-rose-200"
        >
          <div className="flex items-start gap-2">
            <AlertTriangleIcon size={16} className="mt-0.5 shrink-0" />
            <div>
              <p className="font-semibold">
                Chưa thể kiểm tra toàn vẹn nhật ký
              </p>
              <p className="mt-0.5 text-[11px] opacity-90">{chainError}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setChainError(null)}
            className="whitespace-nowrap rounded-full border border-rose-500/35 px-3 py-1 text-[10.5px] font-medium"
          >
            Đóng
          </button>
        </div>
      ) : null}

      {chainResult ? (
        chainResult.valid ? (
          <div
            data-testid="audit-verify-chain-valid-banner"
            className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-500/35 bg-emerald-500/12 px-4 py-3 text-xs text-emerald-800 dark:text-emerald-200"
          >
            <div className="flex items-start gap-2">
              <CheckCircleIcon size={16} className="mt-0.5 shrink-0" />
              <div>
                <p className="font-semibold">
                  Dữ liệu nhật ký toàn vẹn 100% — Không có bản ghi nào bị chỉnh sửa hoặc xóa trái phép
                </p>
                <p className="mt-0.5 text-[11px] opacity-90 tabular-nums">
                  Đã đối chiếu{' '}
                  <strong>
                    {chainResult.checkedCount.toLocaleString('vi-VN')}
                  </strong>{' '}
                  thao tác gần nhất · Kiểm tra lúc{' '}
                  {formatDateTimeVi(chainResult.verifiedAt, {
                    variant: 'fullVn',
                  })}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setChainResult(null)}
              className="whitespace-nowrap rounded-full border border-emerald-500/35 px-3 py-1 text-[10.5px] font-medium"
            >
              Ẩn thông báo
            </button>
          </div>
        ) : (
          <div
            data-testid="audit-verify-chain-broken-banner"
            className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-rose-500/45 bg-rose-500/15 px-4 py-3 text-xs text-rose-800 dark:text-rose-200"
          >
            <div className="flex items-start gap-2">
              <AlertTriangleIcon size={16} className="mt-0.5 shrink-0" />
              <div>
                <p className="font-bold">
                  Cảnh báo bảo mật: Phát hiện sai lệch chữ ký toàn vẹn trong lịch sử nhật ký
                </p>
                <p className="mt-0.5 text-[11px] tabular-nums">
                  Đã rà soát {chainResult.checkedCount.toLocaleString('vi-VN')}{' '}
                  bản ghi · Vị trí sai lệch đầu tiên:{' '}
                  <strong>
                    {chainResult.firstBrokenSeq != null
                      ? `#${chainResult.firstBrokenSeq}`
                      : 'Chưa xác định'}
                  </strong>
                  {chainResult.brokenReason
                    ? ` · ${chainResult.brokenReason}`
                    : ''}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setChainResult(null)}
              className="whitespace-nowrap rounded-full border border-rose-500/45 px-3 py-1 text-[10.5px] font-medium"
            >
              Đóng
            </button>
          </div>
        )
      ) : null}

      {/* Filter Bar + Single 5-Column Table Card */}
      <section className="overflow-hidden rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)]">
        <div className="space-y-3 border-b border-[var(--adm-border)] px-5 py-3.5">
          {stream === 'ADMIN_ACTIONS' ? (
            <div
              role="group"
              aria-label="Lọc theo phân hệ nghiệp vụ"
              className="flex flex-wrap items-center gap-1.5"
            >
              {AUDIT_MODULE_FILTER_PILLS.map((pill) => {
                const active = moduleFilter === pill.id;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    data-testid={`audit-module-pill-${pill.id}`}
                    onClick={() => setModuleFilter(pill.id)}
                    className={`whitespace-nowrap rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      active
                        ? 'bg-[var(--adm-text)] font-semibold text-[var(--adm-surface)]'
                        : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                    }`}
                  >
                    {pill.labelVi}
                  </button>
                );
              })}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative min-w-[240px] flex-1">
              <SearchIcon
                size={14}
                className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[var(--adm-text-muted)]"
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setNotifPage(1);
                  setWhPage(1);
                }}
                placeholder={
                  stream === 'ADMIN_ACTIONS'
                    ? 'Tìm theo nội dung thao tác, người thực hiện, mã đơn / phiếu nhập...'
                    : stream === 'CUSTOMER_NOTIFICATIONS'
                      ? 'Tìm theo email, số điện thoại khách nhận hoặc mã đơn hàng...'
                      : 'Tìm theo mã đơn hàng chuyển khoản...'
                }
                aria-label="Tìm kiếm trong nhật ký"
                className="w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] py-1.5 pr-3 pl-8 text-xs text-[var(--adm-text)] outline-none focus:border-[var(--adm-text)]"
              />
            </div>

            {stream === 'ADMIN_ACTIONS' ? (
              <>
                <label className="inline-flex items-center gap-1.5 text-xs text-[var(--adm-text-muted)]">
                  <span>Từ ngày</span>
                  <input
                    type="date"
                    value={fromDate}
                    onChange={(e) => setFromDate(e.target.value)}
                    className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-1.5 font-mono text-xs text-[var(--adm-text)]"
                  />
                </label>
                <label className="inline-flex items-center gap-1.5 text-xs text-[var(--adm-text-muted)]">
                  <span>Đến ngày</span>
                  <input
                    type="date"
                    value={toDate}
                    onChange={(e) => setToDate(e.target.value)}
                    className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-1.5 font-mono text-xs text-[var(--adm-text)]"
                  />
                </label>
              </>
            ) : null}

            {searchQuery || fromDate || toDate || moduleFilter !== 'ALL' ? (
              <button
                type="button"
                onClick={() => {
                  setModuleFilter('ALL');
                  setSearchQuery('');
                  setFromDate('');
                  setToDate('');
                  setNotifPage(1);
                  setWhPage(1);
                }}
                className="whitespace-nowrap rounded-xl border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]"
              >
                Xóa bộ lọc
              </button>
            ) : null}
          </div>
        </div>

        {/* Stream 1: Admin Actions 5-Column Table */}
        {stream === 'ADMIN_ACTIONS' ? (
          <>
            <div className="overflow-x-auto w-full">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[11px] font-semibold text-[var(--adm-text-muted)]">
                  <tr>
                    <th className="whitespace-nowrap px-4 py-2.5">Thời gian</th>
                    <th className="whitespace-nowrap px-4 py-2.5">Phân hệ</th>
                    <th className="px-4 py-2.5">Nội dung thao tác</th>
                    <th className="px-4 py-2.5">Người thực hiện</th>
                    <th className="whitespace-nowrap px-4 py-2.5 text-right">
                      Chi tiết
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {auditLoading ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="px-4 py-10 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        Đang tải lịch sử hoạt động hệ thống...
                      </td>
                    </tr>
                  ) : auditPag.paginatedItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="px-4 py-10 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        Không có hoạt động nào khớp với điều kiện lọc hiện tại.
                      </td>
                    </tr>
                  ) : (
                    auditPag.paginatedItems.map(
                      ({ log, translated, actor, refLabel }) => (
                        <tr
                          key={log.id}
                          className="hover:bg-[var(--adm-surface-subtle)]"
                        >
                          <td className="whitespace-nowrap px-4 py-3 font-mono text-[11.5px] text-[var(--adm-text-muted)] tabular-nums">
                            {formatDateTimeVi(log.createdAt, {
                              variant: 'fullVn',
                            })}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3">
                            <span className="inline-block whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--adm-text)]">
                              {translated.moduleLabelVi}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <p
                              className="max-w-[420px] truncate font-semibold text-[var(--adm-text)]"
                              title={translated.titleVi}
                            >
                              {translated.titleVi}
                            </p>
                            <p
                              className="mt-0.5 max-w-[420px] truncate text-[11px] text-[var(--adm-text-muted)]"
                              title={`${translated.resourceLabelVi}${refLabel ? ` · ${refLabel}` : ''}`}
                            >
                              {translated.resourceLabelVi}
                              {refLabel ? ` · ${refLabel}` : ''}
                            </p>
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-1.5">
                              <span className="shrink-0 whitespace-nowrap rounded-full bg-[var(--adm-surface-subtle)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--adm-text-muted)]">
                                {actor.roleBadgeVi}
                              </span>
                              <span
                                className="max-w-[210px] truncate font-medium text-[var(--adm-text)]"
                                title={actor.primaryVi}
                              >
                                {actor.primaryVi}
                              </span>
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-right">
                            <button
                              type="button"
                              onClick={() => setSelectedAuditLog(log)}
                              className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-text)] transition-colors hover:border-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                            >
                              Xem thay đổi
                            </button>
                          </td>
                        </tr>
                      ),
                    )
                  )}
                </tbody>
              </table>
            </div>

            <PaginationBar
              page={auditPag.page}
              pageSize={auditPag.pageSize}
              totalItems={auditPag.totalItems}
              pageSizeOptions={auditPag.pageSizeOptions}
              onPageChange={auditPag.setPage}
              onPageSizeChange={auditPag.setPageSize}
              itemLabel="hoạt động"
              loading={auditLoading}
            />
          </>
        ) : null}

        {/* Stream 2: Customer Notifications 5-Column Table */}
        {stream === 'CUSTOMER_NOTIFICATIONS' ? (
          <>
            <div className="overflow-x-auto w-full">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[11px] font-semibold text-[var(--adm-text-muted)]">
                  <tr>
                    <th className="whitespace-nowrap px-4 py-2.5">Thời gian</th>
                    <th className="whitespace-nowrap px-4 py-2.5">Phân hệ</th>
                    <th className="px-4 py-2.5">Nội dung thao tác</th>
                    <th className="px-4 py-2.5">Người thực hiện / Người nhận</th>
                    <th className="whitespace-nowrap px-4 py-2.5 text-right">
                      Chi tiết
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {notifLoading ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="px-4 py-10 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        Đang tải nhật ký gửi tin nhắn &amp; Email...
                      </td>
                    </tr>
                  ) : notifLogs.length === 0 ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="px-4 py-10 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        Chưa có bản ghi gửi Email hoặc Zalo ZNS nào khớp bộ lọc.
                      </td>
                    </tr>
                  ) : (
                    notifLogs.map((n) => {
                      const rec = n as unknown as Record<string, unknown>;
                      const templateCode = asNullableStr(
                        rec.templateCode ?? rec.template_code,
                      );
                      const recipient =
                        asNullableStr(rec.recipient ?? rec.recipientAddress) ||
                        'Khách hàng';
                      const statusMeta = formatNotificationStatusVi(n.status);
                      const createdIso =
                        asNullableStr(rec.sentAt ?? rec.createdAt) ?? '';
                      return (
                        <tr
                          key={n.id}
                          className="hover:bg-[var(--adm-surface-subtle)]"
                        >
                          <td className="whitespace-nowrap px-4 py-3 font-mono text-[11.5px] text-[var(--adm-text-muted)] tabular-nums">
                            {formatDateTimeVi(createdIso, {
                              variant: 'fullVn',
                            })}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3">
                            <span className="inline-block whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 text-[11px] font-medium">
                              {formatNotificationChannelVi(n.channel)}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <p
                              className="max-w-[380px] truncate font-semibold text-[var(--adm-text)]"
                              title={formatNotificationTemplateVi(templateCode)}
                            >
                              {formatNotificationTemplateVi(templateCode)}
                            </p>
                            <span
                              className={`mt-0.5 inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                                statusMeta.tone === 'emerald'
                                  ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                  : statusMeta.tone === 'rose'
                                    ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                    : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                              }`}
                            >
                              {statusMeta.labelVi}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <p
                              className="max-w-[230px] truncate font-medium text-[var(--adm-text)]"
                              title={recipient}
                            >
                              Người nhận: {recipient}
                            </p>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-right">
                            <button
                              type="button"
                              onClick={() => setSelectedNotif(n)}
                              className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-text)] hover:border-[var(--adm-text)]"
                            >
                              Xem thay đổi
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <PaginationBar
              page={notifPage}
              pageSize={notifLimit}
              totalItems={notifPagination.total}
              pageSizeOptions={[10, 20, 50, 100]}
              onPageChange={(p) => setNotifPage(p)}
              onPageSizeChange={(sz) => {
                setNotifLimit(sz);
                setNotifPage(1);
              }}
              itemLabel="thông báo"
              loading={notifLoading}
            />
          </>
        ) : null}

        {/* Stream 3: Bank Webhooks 5-Column Table */}
        {stream === 'BANK_WEBHOOKS' ? (
          <>
            <div className="overflow-x-auto w-full">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[11px] font-semibold text-[var(--adm-text-muted)]">
                  <tr>
                    <th className="whitespace-nowrap px-4 py-2.5">Thời gian</th>
                    <th className="whitespace-nowrap px-4 py-2.5">Phân hệ</th>
                    <th className="px-4 py-2.5">Nội dung thao tác</th>
                    <th className="px-4 py-2.5">Người thực hiện</th>
                    <th className="whitespace-nowrap px-4 py-2.5 text-right">
                      Chi tiết
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {whLoading ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="px-4 py-10 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        Đang tải nhật ký tín hiệu báo có từ ngân hàng...
                      </td>
                    </tr>
                  ) : webhooks.length === 0 ? (
                    <tr>
                      <td
                        colSpan={5}
                        className="px-4 py-10 text-center text-xs text-[var(--adm-text-muted)]"
                      >
                        Chưa ghi nhận tín hiệu báo có ngân hàng nào khớp bộ lọc.
                      </td>
                    </tr>
                  ) : (
                    webhooks.map((wh) => {
                      const statusMeta = formatBankWebhookStatusVi(wh.status);
                      return (
                        <tr
                          key={wh.id || wh.eventId}
                          className="hover:bg-[var(--adm-surface-subtle)]"
                        >
                          <td className="whitespace-nowrap px-4 py-3 font-mono text-[11.5px] text-[var(--adm-text-muted)] tabular-nums">
                            {formatDateTimeVi(wh.occurredAt, {
                              variant: 'fullVn',
                            })}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3">
                            <span className="inline-block whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 text-[11px] font-medium">
                              Đơn hàng &amp; Thu chi
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <p className="font-semibold text-[var(--adm-text)]">
                              Tín hiệu báo có chuyển khoản
                              {wh.orderCode ? ` cho đơn ${wh.orderCode}` : ''}
                              {wh.amountVnd ? ` (${formatVnd(wh.amountVnd)})` : ''}
                            </p>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                              <span
                                className={`inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                                  statusMeta.tone === 'emerald'
                                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                    : statusMeta.tone === 'rose'
                                      ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                      : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                }`}
                              >
                                {statusMeta.labelVi}
                              </span>
                              <span className="text-[11px] text-[var(--adm-text-muted)]">
                                {wh.signatureValid
                                  ? 'Chữ ký ngân hàng hợp lệ'
                                  : 'Chữ ký không hợp lệ'}
                              </span>
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            <span className="font-medium text-[var(--adm-text)]">
                              {formatBankWebhookProviderVi(wh.provider)}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-right">
                            <button
                              type="button"
                              onClick={() => setSelectedWebhook(wh)}
                              className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-text)] hover:border-[var(--adm-text)]"
                            >
                              Xem thay đổi
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <PaginationBar
              page={whPage}
              pageSize={whLimit}
              totalItems={whPagination.total}
              pageSizeOptions={[10, 20, 50, 100]}
              onPageChange={(p) => setWhPage(p)}
              onPageSizeChange={(sz) => {
                setWhLimit(sz);
                setWhPage(1);
              }}
              itemLabel="tín hiệu ngân hàng"
              loading={whLoading}
            />
          </>
        ) : null}
      </section>

      {/* Slide-Over Drawer: Friendly Vietnamese Before <-> After Comparison + Collapsed Advanced Integrity Proof */}
      <AdminModalShell
        open={Boolean(selectedAuditLog)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Chi tiết nội dung thao tác quản trị"
        maxWidthClassName="max-w-xl"
        eyebrow=""
        title={
          selectedAuditLog
            ? translateAuditLogEntryVi({
                action: selectedAuditLog.action,
                resourceType: selectedAuditLog.resourceType,
              }).titleVi
            : 'Chi tiết thao tác'
        }
        onClose={() => setSelectedAuditLog(null)}
      >
        {selectedAuditLog ? (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-2 gap-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3.5">
              <div>
                <p className="text-[11px] text-[var(--adm-text-muted)]">
                  Thời gian ghi nhận
                </p>
                <p className="mt-0.5 font-mono font-semibold tabular-nums">
                  {formatDateTimeVi(selectedAuditLog.createdAt, {
                    variant: 'fullVn',
                  })}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-[var(--adm-text-muted)]">
                  Người thực hiện
                </p>
                <p className="mt-0.5 truncate font-semibold">
                  {
                    formatAuditActorLabelVi({
                      actorType: selectedAuditLog.actorType,
                      actorEmail: selectedAuditLog.actorEmail,
                    }).primaryVi
                  }
                </p>
              </div>
            </div>

            {selectedAuditDiffRows.length > 0 ? (
              <div className="overflow-hidden rounded-2xl border border-[var(--adm-border)]">
                <div className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-4 py-2.5 font-semibold">
                  Đối chiếu thông tin Trước và Sau thao tác
                </div>
                <div className="overflow-x-auto w-full">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[11px] text-[var(--adm-text-muted)]">
                      <tr>
                        <th className="px-3.5 py-2">Trường thông tin</th>
                        <th className="px-3.5 py-2">Trước khi sửa</th>
                        <th className="px-3.5 py-2">Sau thao tác</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--adm-border)]">
                      {selectedAuditDiffRows.map((row) => (
                        <tr
                          key={row.key}
                          className={
                            row.changed ? 'bg-emerald-500/6' : undefined
                          }
                        >
                          <td className="px-3.5 py-2.5 font-medium">
                            {row.labelVi}
                          </td>
                          <td className="max-w-[160px] truncate px-3.5 py-2.5 text-[var(--adm-text-muted)]">
                            {row.beforeText}
                          </td>
                          <td className="max-w-[180px] truncate px-3.5 py-2.5 font-semibold text-[var(--adm-text)]">
                            {row.afterText}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : (
              <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4 text-[var(--adm-text-muted)]">
                Thao tác này không làm thay đổi giá trị trường dữ liệu cũ (chỉ ghi nhận sự kiện thực hiện).
              </div>
            )}

            <details className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3.5">
              <summary className="cursor-pointer font-semibold text-[var(--adm-text)]">
                Chứng thực toàn vẹn nâng cao (dành cho kiểm toán bảo mật)
              </summary>
              <div className="mt-3 space-y-1.5 font-mono text-[11px] text-[var(--adm-text-muted)]">
                <p>
                  Số thứ tự chuỗi toàn vẹn:{' '}
                  <strong className="text-[var(--adm-text)]">
                    {selectedAuditLog.chainSeq ??
                      selectedAuditLog.chain_seq ??
                      'Bản ghi lịch sử trước khi bật chuỗi ký'}
                  </strong>
                </p>
                <p className="break-all">
                  Chữ ký bản ghi:{' '}
                  {selectedAuditLog.entryHash ??
                    selectedAuditLog.entry_hash ??
                    '—'}
                </p>
                <p className="break-all">
                  Chữ ký bản ghi liền trước:{' '}
                  {selectedAuditLog.prevHash ??
                    selectedAuditLog.prev_hash ??
                    '—'}
                </p>
              </div>
            </details>
          </div>
        ) : null}
      </AdminModalShell>

      {/* Slide-Over Drawer: Notification Detail */}
      <AdminModalShell
        open={Boolean(selectedNotif)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Chi tiết thông báo đã gửi khách hàng"
        maxWidthClassName="max-w-lg"
        eyebrow=""
        title="Chi tiết tin nhắn / Email gửi khách hàng"
        onClose={() => setSelectedNotif(null)}
      >
        {selectedNotif ? (
          <div className="space-y-3 text-xs">
            <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3.5 space-y-1.5">
              <p>
                <span className="text-[var(--adm-text-muted)]">Kênh gửi:</span>{' '}
                <strong>{formatNotificationChannelVi(selectedNotif.channel)}</strong>
              </p>
              <p>
                <span className="text-[var(--adm-text-muted)]">Trạng thái:</span>{' '}
                <strong>
                  {formatNotificationStatusVi(selectedNotif.status).labelVi}
                </strong>
              </p>
            </div>
          </div>
        ) : null}
      </AdminModalShell>

      {/* Slide-Over Drawer: Bank Webhook Detail */}
      <AdminModalShell
        open={Boolean(selectedWebhook)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Chi tiết tín hiệu báo có ngân hàng"
        maxWidthClassName="max-w-lg"
        eyebrow=""
        title="Chi tiết tín hiệu báo có từ ngân hàng"
        onClose={() => setSelectedWebhook(null)}
      >
        {selectedWebhook ? (
          <div className="space-y-3 text-xs">
            <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3.5 space-y-1.5">
              <p>
                <span className="text-[var(--adm-text-muted)]">Kênh báo có:</span>{' '}
                <strong>
                  {formatBankWebhookProviderVi(selectedWebhook.provider)}
                </strong>
              </p>
              <p>
                <span className="text-[var(--adm-text-muted)]">Đơn hàng đối chiếu:</span>{' '}
                <strong className="font-mono">
                  {selectedWebhook.orderCode || 'Chưa gắn mã đơn'}
                </strong>
              </p>
              {selectedWebhook.amountVnd ? (
                <p>
                  <span className="text-[var(--adm-text-muted)]">Số tiền ghi nhận:</span>{' '}
                  <strong className="font-mono tabular-nums">
                    {formatVnd(selectedWebhook.amountVnd)}
                  </strong>
                </p>
              ) : null}
              <p>
                <span className="text-[var(--adm-text-muted)]">Xác thực chữ ký bảo mật:</span>{' '}
                <strong>
                  {selectedWebhook.signatureValid ? 'Hợp lệ' : 'Không hợp lệ'}
                </strong>
              </p>
            </div>
          </div>
        ) : null}
      </AdminModalShell>
    </div>
  );
}
