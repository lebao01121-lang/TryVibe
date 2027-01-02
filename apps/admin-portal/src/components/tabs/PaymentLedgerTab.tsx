'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  Permission,
  Role,
  type PaymentReceiptDTO,
  type RmaRequestDTO,
  type SePayConfigStatusDTO,
  type SePaySyncResultDTO,
} from '@atelier/contracts';
import {
  consumeAdminNavigateIntent,
  dispatchAdminNavigate,
  type AdminNavigateIntentDetail,
} from '@/lib/admin-cross-tab-intent';
import {
  AnimatedTelemetryNumber,
  LiveStackedHealthBar,
} from '@atelier/motion-kit';
import {
  adminFetch,
  adminFetchBlob,
  extractList,
  extractPaginatedList,
  getAdminSession,
  triggerBlobDownload,
  hasAdminPermission,
  hasAnyAdminPermission,
  type AdminStoredSession,
  type PaginationMeta,
} from '@/lib/api-client';
import {
  copyTextWithFallback,
  formatDateTimeVi,
  formatVnd as FORMAT_VND,
} from '@/lib/admin-format';
import { AdminModalShell } from '../AdminModalShell';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '../PaginationBar';
import { emitPortalToast } from '../PortalToastBanner';
import { AdminTryVibeReceiptModal } from '../receipts/AdminTryVibeReceiptModal';
import { EInvoiceFinancePanel } from './finance/EInvoiceFinancePanel';
import { formatPaymentMethodVi } from './finance/einvoice-utils';
import { RMA_STATUS_STYLE, RMA_TYPE_LABELS } from './orders/order-utils';

export interface PaymentLedgerNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export type PaymentFocusedPage = 'TRANSACTIONS' | 'EINVOICES';

export interface PaymentLedgerTabProps {
  roles?: readonly Role[];
  session?: AdminStoredSession | null;
  mfaVerified?: boolean;
  darkMode?: boolean;
  focusedPage?: PaymentFocusedPage;
  onNotify?: (payload: PaymentLedgerNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

type PaymentSubTab = 'TRANSACTIONS' | 'WEBHOOKS' | 'EINVOICE_RECEIPTS';
type MethodFilter = 'ALL' | 'VIETQR' | 'VNPAY' | 'MOMO' | 'COD';
type StatusFilter =
  | 'ALL'
  | 'PENDING'
  | 'SUCCEEDED'
  | 'LATE_SUCCEEDED'
  | 'REFUNDED'
  | 'FAILED'
  | 'EXPIRED';

interface RefundRecordItem {
  id: string;
  amountVnd: number;
  status: string;
  reason: string | null;
  rmaId: string | null;
  createdAt: string | null;
}

interface PaymentTransactionRecord {
  id: string;
  orderId: string;
  orderCode: string;
  provider: string;
  txType: string;
  amountVnd: number;
  refundedAmountVnd: number;
  netRefundableVnd: number;
  status: string;
  providerTxId: string | null;
  signatureVerified: boolean;
  createdAt: string | null;
  paidAt: string | null;
  expiresAt: string | null;
  refunds: RefundRecordItem[];
}

interface WebhookLogRecord {
  id: string;
  provider: string;
  eventId: string;
  orderCode: string | null;
  transactionId: string | null;
  signatureValid: boolean;
  signatureHeader: string | null;
  status: string;
  httpStatus: number | null;
  processedAt: string | null;
  createdAt: string | null;
  payload: Record<string, unknown> | null;
}

type ExtendedSePayConfigStatus = SePayConfigStatusDTO & {
  accountNo?: string | null;
  webhookConfigured?: boolean;
  sampleQrImageUrl?: string | null;
};

function formatAdminSePayBankHeader(config: ExtendedSePayConfigStatus): {
  shortName: string;
  subtitle: string | null;
  displayLabel: string;
  displayAccountNo: string;
  copyableAccountNo: string | null;
  sampleQrUrl: string | null;
} {
  const rawName = (config.bankName || 'MB Bank').trim();
  const bankCode = (config.bankCode || 'MB').trim().toUpperCase();
  const bankBin = (config.bankBin || '970422').trim();
  const parenMatch = /^([^(]+?)\s*\(([^)]+)\)\s*$/.exec(rawName);
  const shortName = parenMatch?.[1]?.trim() || rawName;
  const rawParen = parenMatch?.[2]?.trim() || null;
  const subtitle =
    rawParen &&
    rawParen.toUpperCase() !== bankCode &&
    !rawParen.includes(bankBin)
      ? rawParen
      : null;

  const displayLabel = `${shortName} (${bankCode} · ${bankBin})`;
  const unmaskedAccountNo =
    typeof config.accountNo === 'string' && config.accountNo.trim().length > 0
      ? config.accountNo.trim()
      : null;
  const displayAccountNo = unmaskedAccountNo || config.accountNoMasked || '—';

  const explicitSample =
    typeof config.sampleQrImageUrl === 'string' && config.sampleQrImageUrl.trim().length > 0
      ? config.sampleQrImageUrl.trim()
      : null;

  let sampleQrUrl = explicitSample;
  if (!sampleQrUrl && unmaskedAccountNo && bankCode) {
    const qs = new URLSearchParams({
      acc: unmaskedAccountNo,
      bank: bankCode,
      amount: '10000',
      des: `${(config.orderPrefix || 'TRYVIBE').trim()} TEST001`,
      template: (config.qrTemplate || 'compact').trim(),
    });
    sampleQrUrl = `https://qr.sepay.vn/img?${qs.toString()}`;
  }

  return {
    shortName,
    subtitle,
    displayLabel,
    displayAccountNo,
    copyableAccountNo: unmaskedAccountNo,
    sampleQrUrl,
  };
}

function RefundHistoryMiniList({
  refunds,
  subCardCls,
  mutedCls,
}: {
  refunds: readonly RefundRecordItem[];
  subCardCls: string;
  mutedCls: string;
}) {
  const refundPagination = usePagination(refunds, {
    defaultPageSize: 10,
    pageSizeOptions: [5, 10, 20, 50],
  });

  return (
    <div className={`mt-2 overflow-hidden rounded-xl border text-[11px] ${subCardCls}`}>
      <div className="space-y-1.5 p-2.5">
        {refundPagination.paginatedItems.map((rf) => {
          const reasonText = rf.reason || 'Hoàn tiền vận hành';
          return (
            <div
              key={rf.id}
              className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] pb-1 last:border-b-0 last:pb-0"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="whitespace-nowrap font-mono font-semibold tabular-nums">
                  -{FORMAT_VND(rf.amountVnd)}
                </span>
                <span
                  title={reasonText}
                  className={`max-w-[220px] truncate ${mutedCls}`}
                >
                  · {reasonText}
                </span>
              </div>
              <span className="whitespace-nowrap font-mono text-[10px] tabular-nums">
                {formatDateTime(rf.createdAt)}
              </span>
            </div>
          );
        })}
      </div>
      {refunds.length > 5 ? (
        <PaginationBar
          page={refundPagination.page}
          pageSize={refundPagination.pageSize}
          totalItems={refundPagination.totalItems}
          onPageChange={refundPagination.setPage}
          onPageSizeChange={refundPagination.setPageSize}
          pageSizeOptions={refundPagination.pageSizeOptions}
          itemLabel="lần hoàn tiền"
          compact
        />
      ) : null}
    </div>
  );
}

const formatDateTime = (iso: string | null | undefined): string =>
  formatDateTimeVi(iso, { variant: 'withSeconds' });

function normalizeRefund(raw: Record<string, unknown>): RefundRecordItem {
  return {
    id: String(raw.id ?? raw.refundId ?? ''),
    amountVnd: Math.max(0, Math.round(Number(raw.amountVnd ?? 0) || 0)),
    status: String(raw.status ?? 'COMPLETED').toUpperCase(),
    reason: typeof raw.reason === 'string' ? raw.reason : null,
    rmaId: typeof raw.rmaId === 'string' ? raw.rmaId : null,
    createdAt:
      typeof raw.refundedAt === 'string'
        ? raw.refundedAt
        : typeof raw.createdAt === 'string'
          ? raw.createdAt
          : null,
  };
}

function normalizeTransaction(
  raw: Record<string, unknown>,
): PaymentTransactionRecord {
  const amountVnd = Math.max(0, Math.round(Number(raw.amountVnd ?? 0) || 0));
  const rawRefunds = Array.isArray(raw.refunds)
    ? (raw.refunds as Array<Record<string, unknown>>).map(normalizeRefund)
    : [];
  const computedRefunded = rawRefunds.reduce((sum, r) => sum + r.amountVnd, 0);
  const refundedAmountVnd =
    typeof raw.refundedAmountVnd === 'number'
      ? Math.max(0, Math.round(raw.refundedAmountVnd))
      : computedRefunded;
  const txType = String(raw.txType ?? 'CHARGE').toUpperCase();
  const status = String(raw.status ?? 'PENDING').toUpperCase();
  const refundableStatuses = new Set(['SUCCEEDED', 'LATE_SUCCEEDED']);
  const defaultNet =
    txType === 'CHARGE' && refundableStatuses.has(status)
      ? Math.max(0, amountVnd - refundedAmountVnd)
      : 0;
  const netRefundableVnd =
    typeof raw.netRefundableVnd === 'number'
      ? Math.max(0, Math.round(raw.netRefundableVnd))
      : defaultNet;

  return {
    id: String(raw.id ?? raw.transactionId ?? ''),
    orderId: String(raw.orderId ?? ''),
    orderCode: String(raw.orderCode ?? ''),
    provider: String(raw.provider ?? raw.method ?? 'VIETQR').toUpperCase(),
    txType,
    amountVnd,
    refundedAmountVnd,
    netRefundableVnd,
    status,
    providerTxId:
      typeof raw.providerTxId === 'string'
        ? raw.providerTxId
        : typeof raw.providerTransactionId === 'string'
          ? raw.providerTransactionId
          : null,
    signatureVerified: Boolean(raw.signatureVerified),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    paidAt: typeof raw.paidAt === 'string' ? raw.paidAt : null,
    expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : null,
    refunds: rawRefunds,
  };
}

function normalizeWebhook(raw: Record<string, unknown>): WebhookLogRecord {
  const payloadCandidate =
    raw.payload ?? raw.rawPayload ?? raw.payloadJsonb ?? raw.payloadSummary ?? null;
  let parsedPayload: Record<string, unknown> | null = null;
  if (payloadCandidate && typeof payloadCandidate === 'object' && !Array.isArray(payloadCandidate)) {
    parsedPayload = payloadCandidate as Record<string, unknown>;
  } else if (typeof payloadCandidate === 'string') {
    try {
      const p = JSON.parse(payloadCandidate) as unknown;
      if (p && typeof p === 'object' && !Array.isArray(p)) {
        parsedPayload = p as Record<string, unknown>;
      } else {
        parsedPayload = { raw: payloadCandidate };
      }
    } catch {
      parsedPayload = { raw: payloadCandidate };
    }
  }

  const sigValid =
    typeof raw.signatureValid === 'boolean'
      ? raw.signatureValid
      : typeof raw.hmacValid === 'boolean'
        ? raw.hmacValid
        : typeof raw.signatureVerified === 'boolean'
          ? raw.signatureVerified
          : true;

  return {
    id: String(raw.id ?? raw.eventId ?? raw.providerEventId ?? ''),
    provider: String(raw.provider ?? 'VIETQR').toUpperCase(),
    eventId: String(raw.eventId ?? raw.providerEventId ?? raw.id ?? '—'),
    orderCode:
      typeof raw.orderCode === 'string'
        ? raw.orderCode
        : typeof parsedPayload?.orderCode === 'string'
          ? parsedPayload.orderCode
          : null,
    transactionId:
      typeof raw.transactionId === 'string' ? raw.transactionId : null,
    signatureValid: sigValid,
    signatureHeader:
      typeof raw.signatureHeader === 'string'
        ? raw.signatureHeader
        : typeof raw.signature === 'string'
          ? raw.signature
          : null,
    status: String(raw.status ?? 'PROCESSED').toUpperCase(),
    httpStatus: typeof raw.httpStatus === 'number' ? raw.httpStatus : null,
    processedAt:
      typeof raw.processedAt === 'string'
        ? raw.processedAt
        : typeof raw.receivedAt === 'string'
          ? raw.receivedAt
          : null,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    payload: parsedPayload,
  };
}

const TX_STATUS_LABEL: Record<string, string> = {
  PENDING: 'Chờ thanh toán',
  SUCCEEDED: 'Thành công',
  LATE_SUCCEEDED: 'Thanh toán trễ · Cần hoàn',
  REFUNDED: 'Đã hoàn tiền',
  FAILED: 'Thất bại',
  EXPIRED: 'Hết hạn mã QR',
};

const TX_TYPE_LABEL_VI: Record<string, string> = {
  CHARGE: 'Thu tiền',
  REFUND: 'Hoàn tiền',
};

const METHOD_FILTER_LABEL_VI: Record<MethodFilter, string> = {
  ALL: 'Mọi kênh thanh toán',
  VIETQR: 'Chuyển khoản VietQR',
  VNPAY: 'Cổng VNPay',
  MOMO: 'Ví MoMo',
  COD: 'Tiền mặt COD',
};

function formatLinkedRmaOptionVi(rma: RmaRequestDTO): string {
  const typeLabel =
    RMA_TYPE_LABELS[rma.type as keyof typeof RMA_TYPE_LABELS] ?? 'Phiếu đổi trả';
  const statusLabel =
    RMA_STATUS_STYLE[rma.status as keyof typeof RMA_STATUS_STYLE]?.label ??
    'Đang xử lý';
  return `${rma.rmaCode} · ${typeLabel} · ${statusLabel}`;
}

const WEBHOOK_STATUS_LABEL_VI: Record<string, string> = {
  PROCESSED: 'Đã đối soát',
  SUCCEEDED: 'Thành công',
  IGNORED: 'Đã bỏ qua',
  DUPLICATE: 'Trùng lặp',
  DUPLICATE_PAYMENT: 'Khách chuyển thừa · Cần hoàn',
  FAILED: 'Lỗi xử lý',
  PENDING: 'Đang chờ',
};

export function PaymentLedgerTab({
  roles: rolesProp,
  session: sessionProp,
  darkMode = false,
  focusedPage,
  onNotify,
  onRefreshOverview,
}: PaymentLedgerTabProps) {
  const effectiveSession = sessionProp ?? getAdminSession();
  const roles = useMemo(
    () => rolesProp ?? effectiveSession?.user.roles ?? ([] as readonly Role[]),
    [rolesProp, effectiveSession],
  );

  const canReadTransactions = useMemo(
    () =>
      roles.includes(Role.SUPER_ADMIN) ||
      hasAdminPermission(roles, Permission.ORDER_READ),
    [roles],
  );
  const canRefund = useMemo(
    () =>
      roles.includes(Role.SUPER_ADMIN) ||
      hasAnyAdminPermission(roles, [Permission.ORDER_REFUND_APPROVE]),
    [roles],
  );
  const canReadEInvoice = useMemo(
    () =>
      roles.includes(Role.SUPER_ADMIN) ||
      hasAnyAdminPermission(roles, [
        Permission.EINVOICE_READ,
        Permission.EINVOICE_MANAGE,
      ]),
    [roles],
  );
  const canReadWebhooks = useMemo(
    () =>
      canReadTransactions &&
      (!roles.includes(Role.ORDER_STAFF) || roles.includes(Role.SUPER_ADMIN)),
    [canReadTransactions, roles],
  );
  const [einvoiceRefreshKey, setEinvoiceRefreshKey] = useState(0);

  const notify = useCallback(
    (payload: PaymentLedgerNotifyPayload) => {
      if (onNotify) onNotify(payload);
      else emitPortalToast(payload);
    },
    [onNotify],
  );

  const [subTab, setSubTab] = useState<PaymentSubTab>(() => {
    if (focusedPage === 'EINVOICES') return 'EINVOICE_RECEIPTS';
    if (focusedPage === 'TRANSACTIONS') return 'TRANSACTIONS';
    return !canReadTransactions && canReadEInvoice
      ? 'EINVOICE_RECEIPTS'
      : 'TRANSACTIONS';
  });
  const [showSepayDetailsDrawer, setShowSepayDetailsDrawer] = useState(false);

  useEffect(() => {
    if (focusedPage === 'EINVOICES') {
      setSubTab('EINVOICE_RECEIPTS');
    } else if (focusedPage === 'TRANSACTIONS') {
      setSubTab('TRANSACTIONS');
    }
  }, [focusedPage]);

  // Transactions state
  const [transactions, setTransactions] = useState<PaymentTransactionRecord[]>(
    [],
  );
  const [txPagination, setTxPagination] = useState<PaginationMeta>({
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 1,
  });
  const [txLoading, setTxLoading] = useState(true);
  const [txError, setTxError] = useState<string | null>(null);
  const [methodFilter, setMethodFilter] = useState<MethodFilter>('ALL');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [orderSearch, setOrderSearch] = useState('');
  const [txPage, setTxPage] = useState(1);
  const [txLimit, setTxLimit] = useState(20);
  const [expandedTxId, setExpandedTxId] = useState<string | null>(null);

  // Webhooks state
  const [webhooks, setWebhooks] = useState<WebhookLogRecord[]>([]);
  const [whPagination, setWhPagination] = useState<PaginationMeta>({
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 1,
  });
  const [whLoading, setWhLoading] = useState(false);
  const [whError, setWhError] = useState<string | null>(null);
  const [whProvider, setWhProvider] = useState<string>('ALL');
  const [whSigFilter, setWhSigFilter] = useState<'ALL' | 'true' | 'false'>(
    'ALL',
  );
  const [whOrderSearch, setWhOrderSearch] = useState('');
  const [whPage, setWhPage] = useState(1);
  const [whLimit, setWhLimit] = useState(20);
  const [inspectedWebhook, setInspectedWebhook] =
    useState<WebhookLogRecord | null>(null);

  // SePay Auto-Reconciliation state
  const [sepayConfig, setSepayConfig] = useState<ExtendedSePayConfigStatus | null>(
    null,
  );
  const [sepayConfigLoading, setSepayConfigLoading] = useState(true);
  const [sepayConfigError, setSepayConfigError] = useState<string | null>(null);
  const [sepaySyncing, setSepaySyncing] = useState(false);
  const [sepaySyncResult, setSepaySyncResult] = useState<SePaySyncResultDTO | null>(
    null,
  );
  const [sepayCopiedKey, setSepayCopiedKey] = useState<
    'accountNo' | null
  >(null);

  // Refund Modal state
  const [refundTarget, setRefundTarget] =
    useState<PaymentTransactionRecord | null>(null);
  const [refundAmountText, setRefundAmountText] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [refundRmaId, setRefundRmaId] = useState('');
  const [orderRmaOptions, setOrderRmaOptions] = useState<RmaRequestDTO[]>([]);
  const [orderRmasLoading, setOrderRmasLoading] = useState(false);
  const [refundSubmitting, setRefundSubmitting] = useState(false);
  const [refundSubmitError, setRefundSubmitError] = useState<string | null>(
    null,
  );

  // Branded TryVibe Soft Receipt Preview, PDF & Resend Email state
  const [receiptBusyAction, setReceiptBusyAction] = useState<string | null>(
    null,
  );
  const [receiptModalState, setReceiptModalState] = useState<{
    orderCode: string;
    receipts: PaymentReceiptDTO[];
    initialReceiptId: string | null;
  } | null>(null);

  const resolveReceiptsForOrderCode = useCallback(
    async (orderCode: string): Promise<PaymentReceiptDTO[]> => {
      if (!orderCode.trim()) return [];
      const res = await adminFetch<unknown>(
        `/api/v1/admin/orders/${encodeURIComponent(orderCode.trim())}/receipts`,
      );
      if (res.ok && res.data) {
        const list = extractList<PaymentReceiptDTO>(res.data, [
          'receipts',
          'items',
          'list',
        ]);
        if (list.length > 0) return list;
      }
      const fbRes = await adminFetch<unknown>(
        `/api/v1/admin/receipts?orderCode=${encodeURIComponent(orderCode.trim())}&limit=50`,
      );
      if (fbRes.ok && fbRes.data) {
        return extractList<PaymentReceiptDTO>(fbRes.data, [
          'items',
          'receipts',
          'list',
        ]);
      }
      return [];
    },
    [],
  );

  const handleOpenLedgerSoftReceipt = useCallback(
    async (tx: PaymentTransactionRecord) => {
      if (!tx.orderCode) return;
      setReceiptBusyAction(`preview-${tx.id}`);
      const list = await resolveReceiptsForOrderCode(tx.orderCode);
      setReceiptBusyAction(null);
      if (list.length === 0) {
        notify({
          kind: 'info',
          title: 'CHƯA CÓ BIÊN LAI',
          message: `Đơn ${tx.orderCode} chưa có biên lai bản mềm BL-... được phát hành.`,
        });
        return;
      }
      const preferred =
        tx.txType === 'REFUND' || tx.status === 'REFUNDED'
          ? (list.find((r) => r.receiptType === 'REFUND_VOUCHER') ?? list[0])
          : (list.find((r) => r.paymentTxId === tx.id) ??
            list.find((r) => r.receiptType !== 'REFUND_VOUCHER') ??
            list[0]);
      setReceiptModalState({
        orderCode: tx.orderCode,
        receipts: list,
        initialReceiptId: preferred?.id ?? null,
      });
    },
    [notify, resolveReceiptsForOrderCode],
  );

  const handleDownloadLedgerReceiptPdf = useCallback(
    async (receipt: PaymentReceiptDTO) => {
      setReceiptBusyAction(`receipt-pdf-${receipt.id}`);
      const res = await adminFetchBlob(
        `/api/v1/admin/receipts/${encodeURIComponent(receipt.id)}/pdf`,
      );
      setReceiptBusyAction(null);
      if (res.ok && res.data) {
        triggerBlobDownload(
          res.data,
          `Bien-lai-TryVibe-${receipt.receiptNumber}.pdf`,
        );
        notify({
          kind: 'success',
          title: 'TẢI PDF BIÊN LAI',
          message: `Đã tải tệp PDF biên lai ${receipt.receiptNumber} của đơn ${receipt.orderCode}.`,
        });
      } else {
        notify({
          kind: 'error',
          title: 'LỖI TẢI PDF BIÊN LAI',
          message:
            res.error?.message ||
            `Không thể tải PDF biên lai ${receipt.receiptNumber}.`,
        });
      }
    },
    [notify],
  );

  const handleDownloadReceiptPdfByTx = useCallback(
    async (tx: PaymentTransactionRecord) => {
      if (!tx.orderCode) return;
      setReceiptBusyAction(`tx-pdf-${tx.id}`);
      const list = await resolveReceiptsForOrderCode(tx.orderCode);
      setReceiptBusyAction(null);
      const target =
        tx.txType === 'REFUND' || tx.status === 'REFUNDED'
          ? (list.find((r) => r.receiptType === 'REFUND_VOUCHER') ?? list[0])
          : (list.find((r) => r.paymentTxId === tx.id) ??
            list.find((r) => r.receiptType !== 'REFUND_VOUCHER') ??
            list[0]);
      if (!target) {
        notify({
          kind: 'info',
          title: 'CHƯA CÓ BIÊN LAI',
          message: `Đơn ${tx.orderCode} chưa có biên lai PDF để tải xuống.`,
        });
        return;
      }
      await handleDownloadLedgerReceiptPdf(target);
    },
    [handleDownloadLedgerReceiptPdf, notify, resolveReceiptsForOrderCode],
  );

  const handleResendLedgerReceiptEmail = useCallback(
    async (receipt: PaymentReceiptDTO) => {
      setReceiptBusyAction(`receipt-email-${receipt.id}`);
      const res = await adminFetch<unknown>(
        `/api/v1/admin/receipts/${encodeURIComponent(receipt.id)}/resend-email`,
        {
          method: 'POST',
          body: JSON.stringify({ orderCode: receipt.orderCode }),
        },
      );
      setReceiptBusyAction(null);
      if (res.ok) {
        notify({
          kind: 'success',
          title: 'GỬI LẠI BIÊN LAI EMAIL',
          message: `Đã gửi lại email biên lai ${receipt.receiptNumber} cho khách hàng đơn ${receipt.orderCode}.`,
        });
      } else {
        notify({
          kind: 'error',
          title: 'LỖI GỬI EMAIL BIÊN LAI',
          message:
            res.error?.message ||
            `Không thể gửi lại email biên lai ${receipt.receiptNumber}.`,
        });
      }
    },
    [notify],
  );

  const handleResendReceiptEmailByTx = useCallback(
    async (tx: PaymentTransactionRecord) => {
      if (!tx.orderCode) return;
      setReceiptBusyAction(`tx-email-${tx.id}`);
      const list = await resolveReceiptsForOrderCode(tx.orderCode);
      setReceiptBusyAction(null);
      const target =
        tx.txType === 'REFUND' || tx.status === 'REFUNDED'
          ? (list.find((r) => r.receiptType === 'REFUND_VOUCHER') ?? list[0])
          : (list.find((r) => r.paymentTxId === tx.id) ??
            list.find((r) => r.receiptType !== 'REFUND_VOUCHER') ??
            list[0]);
      if (!target) {
        notify({
          kind: 'info',
          title: 'CHƯA CÓ BIÊN LAI',
          message: `Đơn ${tx.orderCode} chưa có biên lai để gửi lại qua email.`,
        });
        return;
      }
      await handleResendLedgerReceiptEmail(target);
    },
    [handleResendLedgerReceiptEmail, notify, resolveReceiptsForOrderCode],
  );

  const loadTransactions = useCallback(async () => {
    if (!canReadTransactions) {
      setTxLoading(false);
      return;
    }
    setTxLoading(true);
    setTxError(null);
    const params = new URLSearchParams();
    params.set('page', String(txPage));
    params.set('limit', String(txLimit));
    if (methodFilter !== 'ALL') {
      params.set('method', methodFilter);
      params.set('provider', methodFilter);
    }
    if (statusFilter !== 'ALL') params.set('status', statusFilter);
    if (orderSearch.trim()) {
      params.set('orderCode', orderSearch.trim());
      params.set('q', orderSearch.trim());
    }

    const res = await adminFetch<unknown>(
      `/api/v1/admin/payments/transactions?${params.toString()}`,
    );
    if (res.ok) {
      const { items, pagination } = extractPaginatedList<Record<string, unknown>>(
        res.data,
        ['items', 'transactions', 'list'],
        txLimit,
      );
      setTransactions(items.map(normalizeTransaction));
      setTxPagination(pagination);
      if (txPage > pagination.totalPages && pagination.totalPages >= 1) {
        setTxPage(pagination.totalPages);
      }
    } else {
      setTxError(
        res.error?.message ||
          'Chưa thể tải sổ cái giao dịch thanh toán từ hệ thống tài chính.',
      );
    }
    setTxLoading(false);
  }, [canReadTransactions, methodFilter, statusFilter, orderSearch, txPage, txLimit]);

  const loadWebhooks = useCallback(async () => {
    setWhLoading(true);
    setWhError(null);
    const params = new URLSearchParams();
    params.set('page', String(whPage));
    params.set('limit', String(whLimit));
    if (whProvider !== 'ALL') params.set('provider', whProvider);
    if (whSigFilter !== 'ALL') params.set('signatureValid', whSigFilter);
    if (whOrderSearch.trim()) params.set('orderCode', whOrderSearch.trim());

    const res = await adminFetch<unknown>(
      `/api/v1/admin/payments/webhooks?${params.toString()}`,
    );
    if (res.ok) {
      const { items, pagination } = extractPaginatedList<Record<string, unknown>>(
        res.data,
        ['items', 'webhooks', 'logs', 'list'],
        whLimit,
      );
      setWebhooks(items.map(normalizeWebhook));
      setWhPagination(pagination);
      if (whPage > pagination.totalPages && pagination.totalPages >= 1) {
        setWhPage(pagination.totalPages);
      }
    } else {
      setWhError(
        res.error?.message ||
          'Chưa thể tải nhật ký đối soát thông báo thanh toán từ hệ thống tài chính.',
      );
    }
    setWhLoading(false);
  }, [whProvider, whSigFilter, whOrderSearch, whPage, whLimit]);

  const loadSePayConfig = useCallback(async () => {
    if (!canReadTransactions) {
      setSepayConfigLoading(false);
      return;
    }
    setSepayConfigLoading(true);
    setSepayConfigError(null);
    const res = await adminFetch<ExtendedSePayConfigStatus>(
      '/api/v1/admin/payments/sepay/config',
    );
    if (res.ok && res.data) {
      setSepayConfig(res.data);
    } else {
      setSepayConfigError(
        res.error?.message ||
          'Chưa thể tải cấu hình đối soát SePay từ hệ thống tài chính.',
      );
    }
    setSepayConfigLoading(false);
  }, [canReadTransactions]);

  const handleCopySePayText = useCallback(
    async (
      key: 'accountNo',
      text: string,
      label?: string,
    ) => {
      if (!text) return;
      const ok = await copyTextWithFallback(text);
      if (!ok) return;
      setSepayCopiedKey(key);
      if (label) {
        notify({
          kind: 'info',
          title: 'ĐÃ SAO CHÉP SEPAY',
          message: `Đã sao chép ${label}.`,
        });
      }
      window.setTimeout(() => {
        setSepayCopiedKey((prev) => (prev === key ? null : prev));
      }, 2000);
    },
    [notify],
  );

  const handleSyncSePay = useCallback(async () => {
    if (sepaySyncing) return;
    setSepaySyncing(true);
    const res = await adminFetch<SePaySyncResultDTO>(
      '/api/v1/admin/payments/sepay/sync',
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
    setSepaySyncing(false);

    if (res.ok && res.data) {
      setSepaySyncResult(res.data);
      const settledCount = res.data.settledOrderCodes.length;
      notify({
        kind: settledCount > 0 ? 'success' : 'info',
        title: 'ĐỒNG BỘ SEPAY',
        message:
          settledCount > 0
            ? `Đã đối soát tự động ${settledCount} đơn hàng: ${res.data.settledOrderCodes.join(', ')}.`
            : res.data.skippedReason
              ? `Hoàn tất kiểm tra SePay (${res.data.skippedReason}).`
              : `Đã kiểm tra ${res.data.checkedPendingCount} đơn chờ và ${res.data.fetchedTransactionsCount} giao dịch ngân hàng — chưa có đơn mới được thanh toán.`,
      });
      await loadSePayConfig();
      if (settledCount > 0) {
        await Promise.all([loadTransactions(), loadWebhooks()]);
        onRefreshOverview?.();
      }
    } else {
      notify({
        kind: 'error',
        title: 'LỖI ĐỒNG BỘ SEPAY',
        message:
          res.error?.message || 'Không thể đồng bộ giao dịch SePay lúc này.',
      });
    }
  }, [
    loadSePayConfig,
    loadTransactions,
    loadWebhooks,
    notify,
    onRefreshOverview,
    sepaySyncing,
  ]);

  useEffect(() => {
    if (focusedPage === 'EINVOICES') return;
    void loadTransactions();
  }, [focusedPage, loadTransactions]);

  useEffect(() => {
    if (focusedPage === 'EINVOICES') return;
    void loadSePayConfig();
  }, [focusedPage, loadSePayConfig]);

  useEffect(() => {
    if (!focusedPage && subTab === 'WEBHOOKS' && canReadWebhooks) {
      void loadWebhooks();
    }
  }, [focusedPage, subTab, canReadWebhooks, loadWebhooks]);

  const kpis = useMemo(() => {
    const chargeRows = transactions.filter((t) => t.txType !== 'REFUND');
    const totalCollected = chargeRows
      .filter((t) => t.status === 'SUCCEEDED' || t.status === 'LATE_SUCCEEDED')
      .reduce((acc, t) => acc + t.amountVnd, 0);
    const totalRefunded = chargeRows.reduce(
      (acc, t) => acc + t.refundedAmountVnd,
      0,
    );
    const totalNetRefundable = chargeRows.reduce(
      (acc, t) => acc + t.netRefundableVnd,
      0,
    );
    const lateCount = chargeRows.filter(
      (t) => t.status === 'LATE_SUCCEEDED',
    ).length;
    return { totalCollected, totalRefunded, totalNetRefundable, lateCount };
  }, [transactions]);

  useEffect(() => {
    if (!canReadTransactions && canReadEInvoice && subTab !== 'EINVOICE_RECEIPTS') {
      setSubTab('EINVOICE_RECEIPTS');
    }
  }, [canReadEInvoice, canReadTransactions, subTab]);

  const openRefundModal = useCallback(
    (
      tx: PaymentTransactionRecord,
      prefill?: { rmaId?: string; rmaCode?: string; refundAmountVnd?: number },
    ) => {
      setRefundTarget(tx);
      const boundedAmount =
        prefill?.refundAmountVnd && prefill.refundAmountVnd > 0
          ? Math.min(tx.netRefundableVnd, Math.round(prefill.refundAmountVnd))
          : tx.netRefundableVnd;
      setRefundAmountText(String(boundedAmount));
      setRefundReason(
        prefill?.rmaCode
          ? `Hoàn tiền theo phiếu đổi trả RMA ${prefill.rmaCode}`
          : tx.status === 'LATE_SUCCEEDED'
            ? 'Hoàn tiền thanh toán trễ sau khi đơn hết hạn giữ chỗ'
            : '',
      );
      setRefundRmaId(prefill?.rmaId ?? '');
      setRefundSubmitError(null);
      setOrderRmaOptions([]);
      if (tx.orderCode) {
        setOrderRmasLoading(true);
        void adminFetch<unknown>(
          `/api/v1/admin/rma?q=${encodeURIComponent(tx.orderCode)}&limit=50`,
        ).then((res) => {
          setOrderRmasLoading(false);
          if (res.ok) {
            const list = extractList<RmaRequestDTO>(res.data, [
              'items',
              'rmas',
              'requests',
              'list',
            ]).filter(
              (r) =>
                !r.orderCode ||
                r.orderCode.toUpperCase() === tx.orderCode.toUpperCase(),
            );
            setOrderRmaOptions(list);
            if (!prefill?.rmaId && prefill?.rmaCode) {
              const hit = list.find((r) => r.rmaCode === prefill.rmaCode);
              if (hit) setRefundRmaId(hit.id);
            }
          }
        });
      }
    },
    [],
  );

  useEffect(() => {
    const applyPaymentIntent = (raw: AdminNavigateIntentDetail | null) => {
      if (!raw || raw.tab !== 'payments') return;
      const intent = raw as AdminNavigateIntentDetail & {
        rmaId?: string;
        rmaCode?: string;
        refundAmountVnd?: number;
      };
      if (
        intent.subTab === 'EINVOICES' ||
        intent.subTab === 'EINVOICE_RECEIPTS'
      ) {
        if (canReadEInvoice) setSubTab('EINVOICE_RECEIPTS');
        return;
      }
      const targetOrderCode = (
        intent.orderCode ??
        intent.searchQuery ??
        ''
      ).trim();
      if (!targetOrderCode || !canReadTransactions) return;
      setSubTab('TRANSACTIONS');
      setOrderSearch(targetOrderCode);
      setTxPage(1);

      if (
        canRefund &&
        (intent.rmaId || intent.rmaCode || intent.refundAmountVnd)
      ) {
        void adminFetch<unknown>(
          `/api/v1/admin/payments/transactions?orderCode=${encodeURIComponent(targetOrderCode)}&q=${encodeURIComponent(targetOrderCode)}&limit=20`,
        ).then((res) => {
          if (!res.ok) return;
          const { items } = extractPaginatedList<Record<string, unknown>>(
            res.data,
            ['items', 'transactions', 'list'],
            20,
          );
          const candidate = items
            .map(normalizeTransaction)
            .find(
              (t) =>
                t.orderCode.toUpperCase() === targetOrderCode.toUpperCase() &&
                t.txType !== 'REFUND' &&
                t.netRefundableVnd > 0,
            );
          if (candidate) {
            openRefundModal(candidate, {
              rmaId: intent.rmaId,
              rmaCode: intent.rmaCode,
              refundAmountVnd: intent.refundAmountVnd,
            });
          }
        });
      }
    };

    applyPaymentIntent(consumeAdminNavigateIntent('payments'));
    const onNavigate = (e: Event) => {
      const detail = (e as CustomEvent<AdminNavigateIntentDetail>).detail;
      if (detail?.tab === 'payments') {
        consumeAdminNavigateIntent('payments');
        applyPaymentIntent(detail);
      }
    };
    window.addEventListener('atelier:admin-navigate', onNavigate);
    return () =>
      window.removeEventListener('atelier:admin-navigate', onNavigate);
  }, [canReadEInvoice, canReadTransactions, canRefund, openRefundModal]);

  const parsedRefundAmount = Number(refundAmountText);
  const refundValidationError = useMemo(() => {
    if (!refundTarget) return null;
    if (!refundAmountText.trim() || !Number.isFinite(parsedRefundAmount)) {
      return 'Vui lòng nhập số tiền hoàn hợp lệ.';
    }
    if (parsedRefundAmount <= 0) {
      return 'Số tiền hoàn phải lớn hơn 0₫.';
    }
    if (parsedRefundAmount > refundTarget.netRefundableVnd) {
      return `Số tiền hoàn (${FORMAT_VND(parsedRefundAmount)}) vượt quá số dư hoàn tối đa (${FORMAT_VND(refundTarget.netRefundableVnd)}).`;
    }
    if (!refundReason.trim()) {
      return 'Vui lòng nhập lý do hoàn tiền để lưu nhật ký kiểm toán.';
    }
    return null;
  }, [refundTarget, refundAmountText, parsedRefundAmount, refundReason]);

  const handleSubmitRefund = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!refundTarget || refundValidationError || !canRefund) return;

    setRefundSubmitting(true);
    setRefundSubmitError(null);

    const idempotencyKey = `adm-ref-${refundTarget.orderCode}-${Date.now()}`;
    const res = await adminFetch<unknown>('/api/v1/admin/payments/refunds', {
      method: 'POST',
      headers: {
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({
        orderId: refundTarget.orderId || refundTarget.orderCode,
        orderCode: refundTarget.orderCode,
        transactionId: refundTarget.id,
        amountVnd: Math.round(parsedRefundAmount),
        reason: refundReason.trim(),
        ...(refundRmaId.trim() ? { rmaId: refundRmaId.trim() } : {}),
        idempotencyKey,
      }),
    });

    setRefundSubmitting(false);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'HOÀN TIỀN THÀNH CÔNG',
        message: `Đã hoàn ${FORMAT_VND(parsedRefundAmount)} cho đơn ${refundTarget.orderCode} và lưu nhật ký kiểm toán.`,
      });
      setRefundTarget(null);
      await loadTransactions();
      onRefreshOverview?.();
    } else {
      setRefundSubmitError(
        res.error?.message ||
          'Yêu cầu hoàn tiền thất bại. Vui lòng kiểm tra lại số dư khả hoàn hoặc quyền phê duyệt hoàn tiền.',
      );
    }
  };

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

  const getStatusCls = (status: string): string => {
    if (status === 'SUCCEEDED' || status === 'PROCESSED') {
      return 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300';
    }
    if (status === 'LATE_SUCCEEDED' || status === 'FAILED') {
      return 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300';
    }
    if (status === 'REFUNDED') {
      return 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
    }
    return 'border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300';
  };

  if (focusedPage === 'EINVOICES') {
    return (
      <div data-testid="payment-ledger-tab" className="space-y-4">
        <EInvoiceFinancePanel
          key={`einvoice-panel-${einvoiceRefreshKey}`}
          roles={roles}
          darkMode={darkMode}
          standaloneHeaderTitle="Biên lai Bán hàng & Hóa đơn Điện tử VAT"
          onNotify={notify}
          onRefreshOverview={onRefreshOverview}
        />
      </div>
    );
  }

  return (
    <div data-testid="payment-ledger-tab" className="space-y-4">
      {/* Compact ~56px Top Header + Inline KPIs */}
      <section className={`rounded-2xl border px-5 py-3 ${cardCls}`}>
        <div className="flex min-h-[44px] flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-base font-semibold tracking-tight">
              {focusedPage === 'TRANSACTIONS'
                ? 'Giao dịch Thanh toán & Hoàn tiền'
                : 'Sổ Cái Thanh Toán, Hoàn Tiền & Hóa Đơn Điện Tử'}
            </h2>
            <span className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
              Thực thu: <AnimatedTelemetryNumber value={kpis.totalCollected} format="vnd" />
            </span>
            <span className="rounded-full border border-blue-500/35 bg-blue-500/15 px-2.5 py-0.5 font-mono text-[11px] font-medium text-blue-700 dark:text-blue-300">
              Khả hoàn: <AnimatedTelemetryNumber value={kpis.totalNetRefundable} format="vnd" />
            </span>
            <span className="rounded-full border border-amber-500/35 bg-amber-500/15 px-2.5 py-0.5 font-mono text-[11px] font-medium text-amber-700 dark:text-amber-300">
              Đã hoàn: <AnimatedTelemetryNumber value={kpis.totalRefunded} format="vnd" />
            </span>
            {kpis.lateCount > 0 ? (
              <span className="rounded-full border border-rose-500/35 bg-rose-500/15 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-rose-700 dark:text-rose-300">
                Thanh toán trễ: <AnimatedTelemetryNumber value={kpis.lateCount} />
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {focusedPage === 'TRANSACTIONS' ? (
              <div className="w-44">
                <LiveStackedHealthBar
                  isDark={darkMode}
                  segments={[
                    {
                      id: 'net-collected',
                      label: 'Số dư giữ ròng',
                      value: kpis.totalNetRefundable,
                      tone: 'emerald',
                    },
                    {
                      id: 'refunded',
                      label: 'Đã hoàn tiền',
                      value: kpis.totalRefunded,
                      tone: 'amber',
                    },
                  ]}
                />
              </div>
            ) : null}
            <button
              type="button"
              onClick={() => {
                void loadSePayConfig();
                if (subTab === 'TRANSACTIONS') {
                  void loadTransactions();
                } else if (subTab === 'WEBHOOKS') {
                  void loadWebhooks();
                } else {
                  setEinvoiceRefreshKey((k) => k + 1);
                }
              }}
              className="rounded-xl bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90"
            >
              Làm mới sổ cái
            </button>
          </div>
        </div>

        {/* Sub-tab Switcher + Health Bar (hidden when focusedPage === 'TRANSACTIONS') */}
        {!focusedPage ? (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--adm-border)] pt-2.5">
          <div className="flex flex-wrap gap-1.5">
            {canReadTransactions ? (
              <button
                type="button"
                data-testid="payment-subtab-transactions"
                onClick={() => setSubTab('TRANSACTIONS')}
                className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                  subTab === 'TRANSACTIONS'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                Sổ cái giao dịch &amp; Hoàn tiền ({txPagination.total})
              </button>
            ) : null}
            {canReadWebhooks ? (
              <button
                type="button"
                data-testid="payment-subtab-webhooks"
                onClick={() => setSubTab('WEBHOOKS')}
                className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                  subTab === 'WEBHOOKS'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                Nhật ký đối soát thông báo ngân hàng
              </button>
            ) : null}
            {canReadEInvoice ? (
              <button
                type="button"
                data-testid="payment-subtab-einvoice"
                onClick={() => setSubTab('EINVOICE_RECEIPTS')}
                className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                  subTab === 'EINVOICE_RECEIPTS'
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                Biên lai &amp; Hóa đơn điện tử (TT 78)
              </button>
            ) : null}
          </div>

          <div className="w-56">
            <LiveStackedHealthBar
              isDark={darkMode}
              segments={[
                {
                  id: 'net-collected',
                  label: 'Số dư giữ ròng',
                  value: kpis.totalNetRefundable,
                  tone: 'emerald',
                },
                {
                  id: 'refunded',
                  label: 'Đã hoàn tiền',
                  value: kpis.totalRefunded,
                  tone: 'amber',
                },
              ]}
            />
          </div>
        </div>
        ) : null}
      </section>

      {/* Sleek 1-Line Bank Status Bar + Details Drawer (replaces bulky 3-card SePay panel above table) */}
      {canReadTransactions && subTab !== 'EINVOICE_RECEIPTS' ? (
        <>
          <section
            data-testid="admin-sepay-panel"
            className={`rounded-2xl border px-4 py-2.5 text-xs ${cardCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
                    sepayConfig?.mode === 'LIVE'
                      ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      : 'border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      sepayConfig?.mode === 'LIVE' ? 'bg-emerald-500' : 'bg-amber-500'
                    }`}
                  />
                  {sepayConfig?.mode === 'LIVE' ? 'Tự động đối soát' : 'Chế độ thử nghiệm'}
                </span>
                {sepayConfigError ? (
                  <span className="truncate text-rose-700 dark:text-rose-300">
                    {sepayConfigError}
                  </span>
                ) : sepayConfig ? (() => {
                  const bankMeta = formatAdminSePayBankHeader(sepayConfig);
                  return (
                    <span className="truncate font-medium">
                      Tài khoản nhận VietQR:{' '}
                      <strong>{bankMeta.shortName}</strong> ·{' '}
                      <span className="font-mono font-semibold tabular-nums">
                        {bankMeta.displayAccountNo}
                      </span>{' '}
                      <span className={mutedCls}>
                        ({sepayConfig.accountName} · {sepayConfig.pendingVietQrCount} đơn QR đang chờ)
                      </span>
                    </span>
                  );
                })() : (
                  <span className={mutedCls}>
                    Đang kiểm tra kết nối ngân hàng nhận VietQR...
                  </span>
                )}
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="admin-sepay-open-details-btn"
                  onClick={() => setShowSepayDetailsDrawer(true)}
                  className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1 text-[11px] font-medium text-[var(--adm-text)] hover:opacity-85"
                >
                  Xem chi tiết kết nối SePay
                </button>
                <button
                  type="button"
                  data-testid="admin-sepay-sync-btn"
                  disabled={sepaySyncing || sepayConfigLoading}
                  onClick={() => void handleSyncSePay()}
                  className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-3.5 py-1 text-[11px] font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {sepaySyncing
                    ? 'Đang đồng bộ...'
                    : 'Đồng bộ giao dịch ngay'}
                </button>
              </div>
            </div>

            {sepaySyncResult ? (
              <div
                role="status"
                data-testid="admin-sepay-sync-result"
                className={`mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-[11px] ${
                  sepaySyncResult.settledOrderCodes.length > 0
                    ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-200'
                    : subCardCls
                }`}
              >
                <span>
                  Đã kiểm tra <strong>{sepaySyncResult.checkedPendingCount}</strong> đơn chờ · quét{' '}
                  <strong>{sepaySyncResult.fetchedTransactionsCount}</strong> giao dịch ngân hàng
                  {sepaySyncResult.settledOrderCodes.length > 0
                    ? ` · Đã chốt: ${sepaySyncResult.settledOrderCodes.join(', ')}`
                    : ' · Chưa phát sinh giao dịch mới khớp đơn chờ'}
                </span>
                <span className={`whitespace-nowrap font-mono text-[10.5px] tabular-nums ${mutedCls}`}>
                  {formatDateTime(sepaySyncResult.syncedAt)}
                </span>
              </div>
            ) : null}
          </section>

          <AdminModalShell
            open={showSepayDetailsDrawer}
            darkMode={darkMode}
            layout="drawer"
            ariaLabel="Chi tiết kết nối ngân hàng SePay và VietQR"
            maxWidthClassName="max-w-lg"
            eyebrow=""
            title="Chi tiết kết nối SePay & Tài khoản VietQR"
            onClose={() => setShowSepayDetailsDrawer(false)}
            cancelLabel="Đóng"
          >
            {sepayConfig ? (() => {
              const bankMeta = formatAdminSePayBankHeader(sepayConfig);
              const webhookReady = Boolean(
                sepayConfig.webhookConfigured ?? sepayConfig.webhookApiKeyConfigured,
              );
              const apiTokenReady = Boolean(sepayConfig.apiTokenConfigured);
              const autoPollReady = Boolean(sepayConfig.autoPollEnabled);
              const readyBadgeCls = (ok: boolean): string =>
                ok
                  ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                  : 'border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300';

              return (
                <div className="space-y-3 text-xs">
                  <div
                    data-testid="admin-sepay-bank-card"
                    className={`rounded-2xl border p-3.5 ${subCardCls}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
                        Tài khoản nhận VietQR
                      </p>
                      {bankMeta.copyableAccountNo ? (
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopySePayText(
                              'accountNo',
                              bankMeta.copyableAccountNo!,
                              `Số tài khoản ${bankMeta.copyableAccountNo}`,
                            )
                          }
                          className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-0.5 text-[10px] font-medium text-[var(--adm-text)]"
                        >
                          {sepayCopiedKey === 'accountNo' ? 'Đã sao chép' : 'Sao chép STK'}
                        </button>
                      ) : null}
                    </div>
                    <p className="mt-1 font-semibold">{bankMeta.displayLabel}</p>
                    <p className="mt-1 whitespace-nowrap font-mono text-sm font-semibold tabular-nums">
                      {bankMeta.displayAccountNo}
                    </p>
                    <p className={`mt-0.5 text-[11px] font-medium uppercase ${secondaryCls}`}>
                      Chủ tài khoản: {sepayConfig.accountName}
                    </p>
                  </div>

                  <div
                    data-testid="admin-sepay-readiness-card"
                    className={`rounded-2xl border p-3.5 ${subCardCls}`}
                  >
                    <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
                      Trạng thái kết nối tự động
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <span className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${readyBadgeCls(webhookReady)}`}>
                        Tín hiệu tức thời: {webhookReady ? 'Đã bật' : 'Chưa cấu hình'}
                      </span>
                      <span className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${readyBadgeCls(apiTokenReady)}`}>
                        Khóa đối soát: {apiTokenReady ? 'Sẵn sàng' : 'Chưa cấu hình'}
                      </span>
                      <span className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${readyBadgeCls(autoPollReady)}`}>
                        Tự động quét:{' '}
                        {autoPollReady
                          ? `Bật · ${Math.round(sepayConfig.pollIntervalMs / 1000)} giây`
                          : 'Đang tắt'}
                      </span>
                    </div>
                    <p className={`mt-2 text-[11px] ${secondaryCls}`}>
                      Cú pháp chuyển khoản: <strong className="font-mono">{sepayConfig.orderPrefix}</strong> · Lần đồng bộ cuối: {formatDateTime(sepayConfig.lastPollAt)}
                    </p>
                  </div>
                </div>
              );
            })() : (
              <p className={`text-xs ${mutedCls}`}>
                {sepayConfigError || 'Đang tải thông tin kết nối SePay...'}
              </p>
            )}
          </AdminModalShell>
        </>
      ) : null}

      {/* SUB-TAB A: Transactions & Refunds */}
      {subTab === 'TRANSACTIONS' && canReadTransactions ? (
        <section className={`overflow-hidden rounded-xl border ${cardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-6 py-4">
            <div className="flex flex-wrap items-center gap-1.5">
              {(['ALL', 'VIETQR', 'VNPAY', 'MOMO', 'COD'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    setMethodFilter(m);
                    setTxPage(1);
                  }}
                  className={`rounded-full px-3 py-1 text-[11px] transition-colors ${
                    methodFilter === m
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] font-semibold'
                      : darkMode
                        ? 'border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]'
                        : 'border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                  }`}
                >
                  {METHOD_FILTER_LABEL_VI[m]}
                </button>
              ))}
              {methodFilter === 'COD' ? (
                <button
                  type="button"
                  data-testid="payment-open-cod-reconcile-btn"
                  onClick={() =>
                    dispatchAdminNavigate({ tab: 'shipments-cod', subTab: 'COD' })
                  }
                  className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-3 py-1 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300"
                >
                  Mở đối soát COD hãng vận chuyển
                </button>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value as StatusFilter);
                  setTxPage(1);
                }}
                aria-label="Lọc trạng thái giao dịch"
                className={`rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
              >
                <option value="ALL">Mọi trạng thái</option>
                <option value="SUCCEEDED">Thành công</option>
                <option value="LATE_SUCCEEDED">Thanh toán trễ</option>
                <option value="PENDING">Chờ thanh toán</option>
                <option value="REFUNDED">Đã hoàn tiền</option>
                <option value="FAILED">Thất bại</option>
                <option value="EXPIRED">Hết hạn</option>
              </select>

              <input
                type="search"
                value={orderSearch}
                onChange={(e) => {
                  setOrderSearch(e.target.value);
                  setTxPage(1);
                }}
                placeholder="Tìm mã đơn (VD: TX-2026...)"
                className={`w-56 rounded-full border px-3.5 py-1.5 font-mono text-xs outline-none ${inputCls}`}
              />
            </div>
          </div>

          {txError ? (
            <div className="p-6 text-xs text-[#C81E1E] dark:text-rose-300">
              {txError}
            </div>
          ) : txLoading ? (
            <div className={`p-8 text-center text-xs ${mutedCls}`}>
              Đang tải sổ cái giao dịch thanh toán...
            </div>
          ) : transactions.length === 0 ? (
            <div className={`p-10 text-center text-xs ${mutedCls}`}>
              Chưa có giao dịch thanh toán nào khớp bộ lọc.
            </div>
          ) : (
            <div className="overflow-x-auto w-full">
              <table className="w-full text-left text-xs">
                <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                  <tr>
                    <th className="whitespace-nowrap px-5 py-3">Đơn hàng &amp; Mã GD</th>
                    <th className="whitespace-nowrap px-4 py-3">Cổng / Loại</th>
                    <th className="whitespace-nowrap px-4 py-3 text-right">Số tiền gốc</th>
                    <th className="whitespace-nowrap px-4 py-3 text-right">Đã hoàn</th>
                    <th className="whitespace-nowrap px-4 py-3 text-right">Khả hoàn còn lại</th>
                    <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                    <th className="whitespace-nowrap px-4 py-3">Thời gian</th>
                    <th className="whitespace-nowrap px-5 py-3 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {transactions.map((tx) => {
                    const isExpanded = expandedTxId === tx.id;
                    const canInitiateRefund =
                      canRefund &&
                      tx.txType !== 'REFUND' &&
                      tx.netRefundableVnd > 0;
                    const txRefDisplay = tx.providerTxId || tx.id;

                    return (
                      <tr key={tx.id} className={rowHoverCls}>
                        <td className="px-5 py-3.5 align-top">
                          {tx.orderCode ? (
                            <button
                              type="button"
                              onClick={() =>
                                dispatchAdminNavigate({
                                  tab: 'orders',
                                  orderCode: tx.orderCode,
                                  searchQuery: tx.orderCode,
                                })
                              }
                              className="whitespace-nowrap font-mono text-xs font-semibold underline decoration-dotted underline-offset-2 tabular-nums hover:opacity-80"
                            >
                              {tx.orderCode}
                            </button>
                          ) : (
                            <p className="whitespace-nowrap font-mono text-xs font-semibold tabular-nums">
                              —
                            </p>
                          )}
                          <p
                            title={txRefDisplay}
                            className={`mt-0.5 max-w-[220px] truncate font-mono text-[10px] ${mutedCls}`}
                          >
                            {tx.providerTxId || tx.id.slice(0, 14)}
                          </p>
                          {tx.refunds.length > 0 ? (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedTxId(isExpanded ? null : tx.id)
                              }
                              className={`mt-1 whitespace-nowrap text-[10.5px] font-medium underline ${goldTextCls}`}
                            >
                              {isExpanded
                                ? 'Ẩn lịch sử hoàn tiền'
                                : `Xem ${tx.refunds.length} giao dịch hoàn tiền`}
                            </button>
                          ) : null}

                          {isExpanded && tx.refunds.length > 0 ? (
                            <RefundHistoryMiniList
                              refunds={tx.refunds}
                              subCardCls={subCardCls}
                              mutedCls={mutedCls}
                            />
                          ) : null}
                        </td>

                        <td className="whitespace-nowrap px-4 py-3.5 align-top">
                          <span className="inline-block whitespace-nowrap rounded-md bg-[var(--adm-text)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--adm-surface)]">
                            {formatPaymentMethodVi(tx.provider)}
                          </span>
                          <p className={`mt-1 whitespace-nowrap text-[10.5px] ${mutedCls}`}>
                            {TX_TYPE_LABEL_VI[tx.txType] ?? tx.txType}
                          </p>
                        </td>

                        <td className="adm-tabular whitespace-nowrap px-4 py-3.5 text-right align-top font-mono font-semibold tabular-nums">
                          {FORMAT_VND(tx.amountVnd)}
                        </td>

                        <td className={`adm-tabular whitespace-nowrap px-4 py-3.5 text-right align-top font-mono tabular-nums ${goldTextCls}`}>
                          {tx.refundedAmountVnd > 0
                            ? FORMAT_VND(tx.refundedAmountVnd)
                            : '0₫'}
                        </td>

                        <td
                          className={`adm-tabular whitespace-nowrap px-4 py-3.5 text-right align-top font-mono font-semibold tabular-nums ${
                            tx.netRefundableVnd > 0
                              ? darkMode
                                ? 'text-emerald-300'
                                : 'text-emerald-700'
                              : mutedCls
                          }`}
                        >
                          {FORMAT_VND(tx.netRefundableVnd)}
                        </td>

                        <td className="whitespace-nowrap px-4 py-3.5 align-top">
                          <span
                            className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${getStatusCls(tx.status)}`}
                          >
                            {TX_STATUS_LABEL[tx.status] ?? tx.status}
                          </span>
                        </td>

                        <td className={`whitespace-nowrap px-4 py-3.5 align-top font-mono text-[10.5px] tabular-nums ${mutedCls}`}>
                          <p>{formatDateTime(tx.paidAt || tx.createdAt)}</p>
                        </td>

                        <td className="whitespace-nowrap px-5 py-3.5 text-right align-top">
                          <div className="inline-flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                            {canReadEInvoice &&
                            tx.orderCode &&
                            (tx.status === 'SUCCEEDED' ||
                              tx.status === 'LATE_SUCCEEDED' ||
                              tx.status === 'REFUNDED' ||
                              tx.txType === 'REFUND') ? (
                              <>
                                <button
                                  type="button"
                                  data-testid={`ledger-soft-receipt-btn-${tx.orderCode}`}
                                  disabled={
                                    receiptBusyAction === `preview-${tx.id}`
                                  }
                                  onClick={() =>
                                    void handleOpenLedgerSoftReceipt(tx)
                                  }
                                  className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--adm-text-muted)] transition-colors hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)] disabled:opacity-50"
                                >
                                  Xem bản mềm Biên lai
                                </button>
                                <button
                                  type="button"
                                  data-testid={`ledger-receipt-pdf-btn-${tx.orderCode}`}
                                  disabled={
                                    receiptBusyAction === `tx-pdf-${tx.id}`
                                  }
                                  onClick={() =>
                                    void handleDownloadReceiptPdfByTx(tx)
                                  }
                                  className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
                                >
                                  Tải PDF Biên lai
                                </button>
                                <button
                                  type="button"
                                  data-testid={`ledger-receipt-email-btn-${tx.orderCode}`}
                                  disabled={
                                    receiptBusyAction === `tx-email-${tx.id}`
                                  }
                                  onClick={() =>
                                    void handleResendReceiptEmailByTx(tx)
                                  }
                                  className="shrink-0 whitespace-nowrap rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-1 text-[10.5px] font-medium text-emerald-700 transition-colors hover:bg-emerald-600 hover:text-white disabled:opacity-50 dark:text-emerald-300"
                                >
                                  Gửi lại Biên lai Email
                                </button>
                              </>
                            ) : null}

                            {canInitiateRefund ? (
                              <button
                                type="button"
                                data-testid={`payment-refund-btn-${tx.orderCode}`}
                                onClick={() => openRefundModal(tx)}
                                className="shrink-0 whitespace-nowrap rounded-full border border-rose-500/35 bg-rose-500/15 px-3.5 py-1.5 text-[11px] font-medium text-rose-700 transition-colors hover:bg-rose-600 hover:text-white dark:text-rose-200"
                              >
                                Hoàn tiền
                              </button>
                            ) : (
                              <span className={`whitespace-nowrap text-[10.5px] ${mutedCls}`}>
                                {tx.netRefundableVnd <= 0 ? 'Hết hạn mức' : 'Chế độ xem'}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Pagination Footer */}
          <PaginationBar
            page={txPagination.page}
            pageSize={txLimit}
            totalItems={txPagination.total}
            onPageChange={(nextPage) => setTxPage(nextPage)}
            onPageSizeChange={(nextLimit) => {
              setTxLimit(nextLimit);
              setTxPage(1);
            }}
            pageSizeOptions={[10, 15, 20, 50, 100]}
            loading={txLoading}
            itemLabel="giao dịch"
          />
        </section>
      ) : null}

      {/* SUB-TAB B: Webhook Reconciliation Logs */}
      {subTab === 'WEBHOOKS' && canReadWebhooks ? (
        <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-6 py-4">
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={whProvider}
                onChange={(e) => {
                  setWhProvider(e.target.value);
                  setWhPage(1);
                }}
                aria-label="Lọc cổng thanh toán"
                className={`rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
              >
                <option value="ALL">Mọi cổng thông báo</option>
                <option value="VIETQR">VIETQR · SePay</option>
                <option value="VNPAY">VNPAY</option>
                <option value="MOMO">MOMO</option>
              </select>

              <select
                value={whSigFilter}
                onChange={(e) => {
                  setWhSigFilter(e.target.value as 'ALL' | 'true' | 'false');
                  setWhPage(1);
                }}
                aria-label="Lọc trạng thái chữ ký"
                className={`rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
              >
                <option value="ALL">Tất cả chữ ký xác thực</option>
                <option value="true">Chữ ký hợp lệ</option>
                <option value="false">Chữ ký bị từ chối</option>
              </select>
            </div>

            <input
              type="search"
              value={whOrderSearch}
              onChange={(e) => {
                setWhOrderSearch(e.target.value);
                setWhPage(1);
              }}
              placeholder="Tìm theo mã đơn hàng..."
              className={`w-56 rounded-full border px-3.5 py-1.5 font-mono text-xs outline-none ${inputCls}`}
            />
          </div>

          {whError ? (
            <div className="p-6 text-xs text-rose-700 dark:text-rose-300">
              {whError}
            </div>
          ) : whLoading ? (
            <div className={`p-8 text-center text-xs ${mutedCls}`}>
              Đang tải nhật ký đối soát thông báo ngân hàng...
            </div>
          ) : webhooks.length === 0 ? (
            <div className={`p-10 text-center text-xs ${mutedCls}`}>
              Chưa ghi nhận bản tin thông báo ngân hàng nào khớp bộ lọc.
            </div>
          ) : (
            <div className="overflow-x-auto w-full">
              <table className="w-full text-left text-xs">
                <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                  <tr>
                    <th className="whitespace-nowrap px-5 py-3">Cổng &amp; Mã sự kiện</th>
                    <th className="whitespace-nowrap px-4 py-3">Mã đơn</th>
                    <th className="whitespace-nowrap px-4 py-3">Chữ ký xác thực</th>
                    <th className="whitespace-nowrap px-4 py-3">Trạng thái xử lý</th>
                    <th className="whitespace-nowrap px-4 py-3">Thời gian nhận</th>
                    <th className="whitespace-nowrap px-5 py-3 text-right">Dữ liệu đối chiếu</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {webhooks.map((wh) => (
                    <tr key={`${wh.id}-${wh.eventId}`} className={rowHoverCls}>
                      <td className="px-5 py-3.5">
                        <span className="inline-block whitespace-nowrap rounded-md bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--adm-surface)]">
                          {wh.provider}
                        </span>
                        <p
                          title={wh.eventId}
                          className="mt-1 max-w-[240px] truncate font-mono text-[11px] font-medium"
                        >
                          {wh.eventId}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 font-mono text-xs tabular-nums">
                        {wh.orderCode || '—'}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5">
                        <span
                          className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                            wh.signatureValid
                              ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              : 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              wh.signatureValid ? 'bg-emerald-500' : 'bg-rose-500'
                            }`}
                          />
                          {wh.signatureValid ? 'Chữ ký hợp lệ' : 'Chữ ký từ chối'}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 text-[11px] tabular-nums">
                        {WEBHOOK_STATUS_LABEL_VI[wh.status] ?? wh.status}
                        {wh.httpStatus ? ` · Mã ${wh.httpStatus}` : ''}
                      </td>
                      <td className={`whitespace-nowrap px-4 py-3.5 font-mono text-[10.5px] tabular-nums ${mutedCls}`}>
                        {formatDateTime(wh.processedAt || wh.createdAt)}
                      </td>
                      <td className="whitespace-nowrap px-5 py-3.5 text-right">
                        <button
                          type="button"
                          onClick={() => setInspectedWebhook(wh)}
                          className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] text-[var(--adm-text-muted)] hover:bg-[var(--adm-surface-subtle)] hover:text-[var(--adm-text)]"
                        >
                          Xem dữ liệu đối chiếu
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <PaginationBar
            page={whPagination.page}
            pageSize={whLimit}
            totalItems={whPagination.total}
            onPageChange={(nextPage) => setWhPage(nextPage)}
            onPageSizeChange={(nextLimit) => {
              setWhLimit(nextLimit);
              setWhPage(1);
            }}
            pageSizeOptions={[10, 15, 20, 50, 100]}
            loading={whLoading}
            itemLabel="bản tin thông báo"
          />
        </section>
      ) : null}

      {/* SUB-TAB C: Biên lai & Hóa đơn Điện tử (Stage 7) */}
      {subTab === 'EINVOICE_RECEIPTS' && canReadEInvoice ? (
        <EInvoiceFinancePanel
          key={`einvoice-panel-${einvoiceRefreshKey}`}
          roles={roles}
          darkMode={darkMode}
          onNotify={notify}
          onRefreshOverview={onRefreshOverview}
        />
      ) : null}

      {/* Partial / Full Refund Drawer */}
      <AdminModalShell
        open={Boolean(refundTarget)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Xử lý hoàn tiền giao dịch"
        maxWidthClassName="max-w-lg"
        eyebrow=""
        title={refundTarget ? `Hoàn tiền đơn ${refundTarget.orderCode}` : 'Hoàn tiền giao dịch'}
        onClose={() => setRefundTarget(null)}
        onSubmit={handleSubmitRefund}
        submitLabel="Xác nhận hoàn tiền"
        submittingLabel="Đang xử lý hoàn tiền..."
        submitting={refundSubmitting}
        submitDisabled={Boolean(refundValidationError)}
        submitTestId="refund-confirm-submit-btn"
        submitClassName="bg-rose-600 text-white hover:bg-rose-700"
      >
        {refundTarget ? (
          <div className="space-y-4">
            <div className={`grid grid-cols-3 gap-2.5 rounded-2xl border p-3.5 text-xs ${subCardCls}`}>
              <div>
                <span className={`block text-[10px] uppercase ${mutedCls}`}>
                  Số tiền đã thu
                </span>
                <strong className="adm-tabular font-mono text-sm">
                  {FORMAT_VND(refundTarget.amountVnd)}
                </strong>
              </div>
              <div>
                <span className={`block text-[10px] uppercase ${mutedCls}`}>
                  Đã hoàn
                </span>
                <strong className={`adm-tabular font-mono text-sm ${goldTextCls}`}>
                  {FORMAT_VND(refundTarget.refundedAmountVnd)}
                </strong>
              </div>
              <div>
                <span className={`block text-[10px] uppercase ${mutedCls}`}>
                  Khả hoàn tối đa
                </span>
                <strong
                  className={`adm-tabular font-mono text-sm ${
                    darkMode ? 'text-emerald-300' : 'text-emerald-700'
                  }`}
                >
                  {FORMAT_VND(refundTarget.netRefundableVnd)}
                </strong>
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between">
                <label className={`text-xs ${secondaryCls}`} htmlFor="refund-amount-input">
                  Số tiền hoàn (VND) *
                </label>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setRefundAmountText(String(refundTarget.netRefundableVnd))
                    }
                    className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10px]"
                  >
                    Hoàn 100%
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setRefundAmountText(
                        String(Math.max(1, Math.floor(refundTarget.netRefundableVnd / 2))),
                      )
                    }
                    className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10px]"
                  >
                    Hoàn 50%
                  </button>
                </div>
              </div>
              <input
                id="refund-amount-input"
                data-testid="refund-amount-input"
                type="number"
                min={1}
                max={refundTarget.netRefundableVnd}
                required
                value={refundAmountText}
                onChange={(e) => setRefundAmountText(e.target.value)}
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-sm outline-none ${inputCls}`}
              />
            </div>

            <label className="block text-xs">
              <span className={secondaryCls}>Lý do hoàn tiền *</span>
              <textarea
                data-testid="refund-reason-input"
                rows={3}
                required
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
                placeholder="VD: Khách hoàn trả 1 sản phẩm theo phiếu đổi trả hoặc chuyển khoản trễ sau khi hết giữ chỗ..."
                className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              />
            </label>

            <label className="block text-xs">
              <span className={secondaryCls}>Phiếu đổi trả liên kết</span>
              <select
                data-testid="refund-rma-select"
                value={refundRmaId}
                onChange={(e) => setRefundRmaId(e.target.value)}
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
              >
                <option value="">
                  {orderRmasLoading
                    ? 'Đang tải danh sách phiếu đổi trả của đơn...'
                    : orderRmaOptions.length === 0
                      ? '— Không gắn phiếu đổi trả —'
                      : '— Chọn phiếu đổi trả của đơn hàng —'}
                </option>
                {orderRmaOptions.map((rma) => (
                  <option key={rma.id} value={rma.id}>
                    {formatLinkedRmaOptionVi(rma)}
                  </option>
                ))}
                {refundRmaId &&
                !orderRmaOptions.some((r) => r.id === refundRmaId) ? (
                  <option value={refundRmaId}>{refundRmaId}</option>
                ) : null}
              </select>
            </label>

            {refundValidationError ? (
              <p
                role="alert"
                data-testid="refund-validation-error"
                className="rounded-xl border border-rose-500/35 bg-rose-500/15 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
              >
                {refundValidationError}
              </p>
            ) : null}

            {refundSubmitError ? (
              <p
                role="alert"
                className="rounded-xl border border-rose-500/35 bg-rose-500/15 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
              >
                {refundSubmitError}
              </p>
            ) : null}
          </div>
        ) : null}
      </AdminModalShell>

      {/* Webhook Payload Inspector Drawer */}
      <AdminModalShell
        open={Boolean(inspectedWebhook)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Chi tiết dữ liệu đối chiếu thông báo ngân hàng"
        maxWidthClassName="max-w-2xl"
        eyebrow=""
        title={
          inspectedWebhook
            ? `Đối chiếu thông báo · ${inspectedWebhook.provider} · ${inspectedWebhook.eventId}`
            : 'Chi tiết dữ liệu đối chiếu'
        }
        onClose={() => setInspectedWebhook(null)}
        cancelLabel="Đóng"
      >
        {inspectedWebhook ? (
          <div className="space-y-4">
            <div className={`grid gap-2 rounded-2xl border p-3.5 text-xs sm:grid-cols-2 ${subCardCls}`}>
              <div>
                <span className={mutedCls}>Chữ ký xác thực: </span>
                <strong
                  className={
                    inspectedWebhook.signatureValid
                      ? 'text-emerald-700 dark:text-emerald-300'
                      : 'text-rose-700 dark:text-rose-300'
                  }
                >
                  {inspectedWebhook.signatureValid ? 'Chữ ký hợp lệ' : 'Chữ ký từ chối'}
                </strong>
              </div>
              <div>
                <span className={mutedCls}>Mã đơn hàng: </span>
                <strong className="font-mono">{inspectedWebhook.orderCode || '—'}</strong>
              </div>
              <div>
                <span className={mutedCls}>Trạng thái xử lý: </span>
                <strong>
                  {WEBHOOK_STATUS_LABEL_VI[inspectedWebhook.status] ?? inspectedWebhook.status}
                </strong>
              </div>
              <div>
                <span className={mutedCls}>Thời điểm xử lý: </span>
                <strong className="font-mono">
                  {formatDateTime(
                    inspectedWebhook.processedAt || inspectedWebhook.createdAt,
                  )}
                </strong>
              </div>
              {inspectedWebhook.signatureHeader ? (
                <div className="sm:col-span-2 break-all">
                  <span className={mutedCls}>Mã chữ ký nhận được: </span>
                  <code className="font-mono text-[11px]">{inspectedWebhook.signatureHeader}</code>
                </div>
              ) : null}
            </div>

            <div>
              <p className={`text-[11px] font-semibold ${mutedCls}`}>
                Dữ liệu đối chiếu nguyên bản từ cổng thanh toán
              </p>
              <pre className="mt-1.5 max-h-96 overflow-auto rounded-xl border border-[var(--adm-border-strong)] bg-[#111214] p-4 font-mono text-[11px] leading-relaxed text-zinc-100">
                {JSON.stringify(
                  inspectedWebhook.payload ?? {
                    eventId: inspectedWebhook.eventId,
                    provider: inspectedWebhook.provider,
                    orderCode: inspectedWebhook.orderCode,
                    status: inspectedWebhook.status,
                  },
                  null,
                  2,
                )}
              </pre>
            </div>
          </div>
        ) : null}
      </AdminModalShell>

      {/* Branded TryVibe Soft Receipt Preview Modal */}
      <AdminTryVibeReceiptModal
        open={Boolean(receiptModalState)}
        receipts={receiptModalState?.receipts ?? []}
        initialReceiptId={receiptModalState?.initialReceiptId ?? null}
        roles={roles}
        busyAction={receiptBusyAction}
        onDownloadPdf={(rc) => void handleDownloadLedgerReceiptPdf(rc)}
        onResendEmail={(rc) => void handleResendLedgerReceiptEmail(rc)}
        onClose={() => setReceiptModalState(null)}
      />
    </div>
  );
}
