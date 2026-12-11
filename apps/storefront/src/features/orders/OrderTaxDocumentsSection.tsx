'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  BuyerVatInfoSchema,
  BuyerVatType,
  EInvoiceKind,
  EInvoiceStatus,
  normalizeVietnamTaxCode,
  OrderStatus,
  ReceiptType,
  validateVietnamTaxCode,
  type BuyerVatInfo,
  type EInvoiceDTO,
  type PaymentReceiptDTO,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { apiDownloadFile, apiFetch, getStoredSession } from '@/lib/api-client';
import { FORMAT_VND } from '@/lib/catalog-data';

export interface OrderTaxDocumentsSectionProps {
  mode: 'detail' | 'lookup';
  orderCode: string;
  orderStatus: OrderStatus;
  createdAt: string;
  paidAt?: string | null;
  vatInvoiceRequested?: boolean;
  buyerVatInfo?: BuyerVatInfo | null;
  vatRequestDeadlineAt?: string | null;
  defaultBuyerName?: string;
  defaultBuyerEmail?: string | null;
  defaultBuyerAddress?: string;
  /** Required when `mode === 'lookup'` for verified public document access. */
  lookupContact?: string;
  /** Callback invoked after a post-order VAT request succeeds so parent can refresh order state. */
  onVatRequested?: () => void | Promise<void>;
}

const RECEIPT_TYPE_LABELS_VI: Record<string, string> = {
  [ReceiptType.PAYMENT]: 'Biên lai Thanh toán',
  [ReceiptType.COD_COLLECTED]: 'Biên lai Thu hộ COD',
  [ReceiptType.REFUND_VOUCHER]: 'Phiếu Hoàn tiền (RMA)',
};

const EINVOICE_KIND_LABELS_VI: Record<string, { label: string; badgeClass: string }> = {
  [EInvoiceKind.ORIGINAL]: {
    label: 'HĐĐT Gốc',
    badgeClass: 'border-[#B08A4A]/50 bg-[#1C1410] text-[#EBCF8F]',
  },
  [EInvoiceKind.ADJUSTMENT_DECREASE]: {
    label: 'HĐĐT Điều chỉnh giảm (RMA)',
    badgeClass: 'border-amber-400/70 bg-amber-50 text-amber-950',
  },
  [EInvoiceKind.ADJUSTMENT_INCREASE]: {
    label: 'HĐĐT Điều chỉnh tăng',
    badgeClass: 'border-sky-400/70 bg-sky-50 text-sky-950',
  },
  [EInvoiceKind.REPLACEMENT]: {
    label: 'HĐĐT Thay thế',
    badgeClass: 'border-indigo-400/70 bg-indigo-50 text-indigo-950',
  },
};

const EINVOICE_STATUS_LABELS_VI: Record<string, { label: string; badgeClass: string }> = {
  [EInvoiceStatus.REQUESTED]: {
    label: 'Đã tiếp nhận yêu cầu',
    badgeClass: 'border-[#B08A4A]/40 bg-[#FBF7EF] text-[#5C431C]',
  },
  [EInvoiceStatus.DRAFT]: {
    label: 'Bản nháp',
    badgeClass: 'border-[#B08A4A]/35 bg-white text-[#6B5B4C]',
  },
  [EInvoiceStatus.ISSUED_XML]: {
    label: 'Đã tạo XML TT 78',
    badgeClass: 'border-sky-300 bg-sky-50 text-sky-900',
  },
  [EInvoiceStatus.CQT_SIGNED]: {
    label: 'Đã cấp mã CQT',
    badgeClass: 'border-emerald-400/70 bg-emerald-50 text-emerald-900',
  },
  [EInvoiceStatus.SENT_TO_BUYER]: {
    label: 'Đã cấp mã CQT & gửi Email',
    badgeClass: 'border-emerald-500/70 bg-emerald-50 text-emerald-950',
  },
  [EInvoiceStatus.ADJUSTED]: {
    label: 'Đã có HĐ Điều chỉnh',
    badgeClass: 'border-amber-400/70 bg-amber-50 text-amber-950',
  },
  [EInvoiceStatus.REPLACED]: {
    label: 'Đã bị Thay thế',
    badgeClass: 'border-indigo-400/70 bg-indigo-50 text-indigo-950',
  },
  [EInvoiceStatus.CANCELLED]: {
    label: 'Đã hủy (Mẫu 04/SS-HĐĐT)',
    badgeClass: 'border-[#8B2E2E]/40 bg-[#FFF5F4] text-[#8B2E2E]',
  },
};

function extractArray<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) {
    return payload as T[];
  }
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    const list = rec.items ?? rec.einvoices ?? rec.receipts;
    if (Array.isArray(list)) {
      return list as T[];
    }
  }
  return [];
}

function formatRemainingCountdownVi(deadlineMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((deadlineMs - nowMs) / 1000));
  const hours = Math.floor(diffSec / 3600);
  const minutes = Math.floor((diffSec % 3600) / 60);
  if (hours > 0) {
    return `${hours} giờ ${String(minutes).padStart(2, '0')} phút`;
  }
  const seconds = diffSec % 60;
  return `${minutes} phút ${String(seconds).padStart(2, '0')} giây`;
}

export function OrderTaxDocumentsSection({
  mode,
  orderCode,
  orderStatus,
  createdAt,
  paidAt,
  vatInvoiceRequested = false,
  buyerVatInfo = null,
  vatRequestDeadlineAt = null,
  defaultBuyerName = '',
  defaultBuyerEmail = null,
  defaultBuyerAddress = '',
  lookupContact = '',
  onVatRequested,
}: OrderTaxDocumentsSectionProps) {
  const [receipts, setReceipts] = useState<PaymentReceiptDTO[]>([]);
  const [einvoices, setEinvoices] = useState<EInvoiceDTO[]>([]);
  const [loadingDocs, setLoadingDocs] = useState(true);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const [docError, setDocError] = useState<string | null>(null);
  const [docSuccess, setDocSuccess] = useState<string | null>(null);

  // Inline post-order VAT request form
  const [vatFormOpen, setVatFormOpen] = useState(false);
  const [vatBuyerType, setVatBuyerType] = useState<BuyerVatType>(
    buyerVatInfo?.buyerType ?? BuyerVatType.CORPORATE,
  );
  const [vatTaxCode, setVatTaxCode] = useState(buyerVatInfo?.taxCode ?? '');
  const [vatCompanyName, setVatCompanyName] = useState(buyerVatInfo?.companyName ?? '');
  const [vatFullName, setVatFullName] = useState(
    buyerVatInfo?.fullName ?? defaultBuyerName ?? '',
  );
  const [vatTaxAddress, setVatTaxAddress] = useState(
    buyerVatInfo?.taxAddress ?? defaultBuyerAddress ?? '',
  );
  const [vatInvoiceEmail, setVatInvoiceEmail] = useState(
    buyerVatInfo?.invoiceEmail ?? defaultBuyerEmail ?? '',
  );
  const [submittingVat, setSubmittingVat] = useState(false);
  const [vatError, setVatError] = useState<string | null>(null);
  const [vatSuccess, setVatSuccess] = useState<string | null>(null);
  const [localVatRequested, setLocalVatRequested] = useState(vatInvoiceRequested);
  const [nowMs, setNowMs] = useState<number | null>(null);

  useEffect(() => {
    setNowMs(Date.now());
  }, []);

  useEffect(() => {
    setLocalVatRequested(vatInvoiceRequested);
  }, [vatInvoiceRequested]);

  const effectiveDeadlineIso = useMemo(() => {
    if (vatRequestDeadlineAt) return vatRequestDeadlineAt;
    const createdMs = Date.parse(createdAt);
    if (!Number.isFinite(createdMs)) return null;
    return new Date(createdMs + 24 * 60 * 60 * 1000).toISOString();
  }, [createdAt, vatRequestDeadlineAt]);

  const deadlineMs = useMemo(() => {
    if (!effectiveDeadlineIso) return null;
    const parsed = Date.parse(effectiveDeadlineIso);
    return Number.isFinite(parsed) ? parsed : null;
  }, [effectiveDeadlineIso]);

  const isDeadlineOpen =
    deadlineMs !== null && nowMs !== null && nowMs <= deadlineMs;

  useEffect(() => {
    if (!isDeadlineOpen || localVatRequested) return undefined;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [isDeadlineOpen, localVatRequested]);

  const buildUrls = useCallback(() => {
    if (mode === 'lookup') {
      const cleanContact = lookupContact.trim();
      const params = new URLSearchParams();
      params.set('orderCode', orderCode);
      params.set('contact', cleanContact);
      if (cleanContact.includes('@')) {
        params.set('email', cleanContact);
      } else if (cleanContact) {
        params.set('phone', cleanContact);
      }
      const qs = params.toString();
      return {
        receiptsList: `/bff/v1/storefront/orders/lookup/receipts?${qs}`,
        receiptPdf: (receiptId?: string) =>
          `/bff/v1/storefront/orders/lookup/receipt-pdf?${qs}${receiptId ? `&receiptId=${encodeURIComponent(receiptId)}` : ''}`,
        einvoiceList: `/bff/v1/storefront/orders/lookup/einvoice?${qs}`,
        einvoicePdf: (einvoiceId?: string) =>
          `/bff/v1/storefront/orders/lookup/einvoice/pdf?${qs}${einvoiceId ? `&einvoiceId=${encodeURIComponent(einvoiceId)}` : ''}`,
        einvoiceXml: (einvoiceId?: string) =>
          `/bff/v1/storefront/orders/lookup/einvoice/xml?${qs}${einvoiceId ? `&einvoiceId=${encodeURIComponent(einvoiceId)}` : ''}`,
        einvoiceRequest: '/bff/v1/storefront/orders/lookup/einvoice-request',
        skipAuthRefresh: true,
      };
    }

    const hasJwt = Boolean(getStoredSession()?.accessToken);
    const prefix = hasJwt
      ? `/bff/v1/customers/me/orders/${encodeURIComponent(orderCode)}`
      : `/bff/v1/storefront/orders/${encodeURIComponent(orderCode)}`;

    return {
      receiptsList: `${prefix}/receipts`,
      receiptPdf: (receiptId?: string) =>
        `${prefix}/receipt-pdf${receiptId ? `?receiptId=${encodeURIComponent(receiptId)}` : ''}`,
      einvoiceList: `${prefix}/einvoice`,
      einvoicePdf: (einvoiceId?: string) =>
        `${prefix}/einvoice/pdf${einvoiceId ? `?einvoiceId=${encodeURIComponent(einvoiceId)}` : ''}`,
      einvoiceXml: (einvoiceId?: string) =>
        `${prefix}/einvoice/xml${einvoiceId ? `?einvoiceId=${encodeURIComponent(einvoiceId)}` : ''}`,
      einvoiceRequest: `${prefix}/einvoice-request`,
      skipAuthRefresh: !hasJwt,
    };
  }, [lookupContact, mode, orderCode]);

  const fetchDocuments = useCallback(async () => {
    if (mode === 'lookup' && !lookupContact.trim()) {
      setLoadingDocs(false);
      return;
    }

    setLoadingDocs(true);
    const urls = buildUrls();
    const [receiptRes, einvoiceRes] = await Promise.all([
      apiFetch<PaymentReceiptDTO[] | { items?: PaymentReceiptDTO[] }>(urls.receiptsList, {
        skipAuthRefresh: urls.skipAuthRefresh,
      }),
      apiFetch<EInvoiceDTO[] | { items?: EInvoiceDTO[] }>(urls.einvoiceList, {
        skipAuthRefresh: urls.skipAuthRefresh,
      }),
    ]);

    if (receiptRes.ok && receiptRes.data) {
      setReceipts(extractArray<PaymentReceiptDTO>(receiptRes.data));
    } else {
      setReceipts([]);
    }

    if (einvoiceRes.ok && einvoiceRes.data) {
      setEinvoices(extractArray<EInvoiceDTO>(einvoiceRes.data));
    } else {
      setEinvoices([]);
    }

    setLoadingDocs(false);
  }, [buildUrls, lookupContact, mode]);

  useEffect(() => {
    void fetchDocuments();
  }, [fetchDocuments]);

  const handleDownload = async (
    key: string,
    url: string,
    fallbackFilename: string,
  ) => {
    setDownloadingKey(key);
    setDocError(null);
    setDocSuccess(null);

    const urls = buildUrls();
    const res = await apiDownloadFile(url, fallbackFilename, {
      skipAuthRefresh: urls.skipAuthRefresh,
    });

    setDownloadingKey(null);
    if (!res.ok) {
      setDocError(
        res.error?.message ||
          'Chứng từ chưa sẵn sàng để tải xuống. Biên lai sẽ tự động tạo ngay khi đơn hàng thanh toán thành công.',
      );
      return;
    }

    setDocSuccess(`Đã tải xuống chứng từ: ${res.filename ?? fallbackFilename}`);
  };

  const liveMstValidation = useMemo(() => {
    const raw = vatTaxCode.trim();
    if (!raw) return null;
    return validateVietnamTaxCode(raw);
  }, [vatTaxCode]);

  const handleSubmitVatRequest = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setVatError(null);
    setVatSuccess(null);

    const normalizedTaxCode = normalizeVietnamTaxCode(vatTaxCode);
    const parsed = BuyerVatInfoSchema.safeParse({
      buyerType: vatBuyerType,
      taxCode: normalizedTaxCode || null,
      companyName: vatCompanyName.trim() || null,
      fullName: (vatFullName.trim() || defaultBuyerName.trim()) || null,
      taxAddress: (vatTaxAddress.trim() || defaultBuyerAddress.trim()) || null,
      invoiceEmail: (vatInvoiceEmail.trim() || defaultBuyerEmail?.trim() || '') || null,
    });

    if (!parsed.success) {
      setVatError(
        parsed.error.issues[0]?.message ||
          'Thông tin hóa đơn VAT chưa hợp lệ. Vui lòng kiểm tra Mã số thuế và tên đơn vị.',
      );
      return;
    }

    setSubmittingVat(true);
    const urls = buildUrls();
    const payloadBody =
      mode === 'lookup'
        ? {
            orderCode,
            contact: lookupContact.trim(),
            buyerVatInfo: parsed.data,
          }
        : {
            buyerVatInfo: parsed.data,
          };

    const res = await apiFetch<EInvoiceDTO>(urls.einvoiceRequest, {
      method: 'POST',
      skipAuthRefresh: urls.skipAuthRefresh,
      timeoutMs: 25_000,
      body: JSON.stringify(payloadBody),
    });

    setSubmittingVat(false);
    if (!res.ok) {
      setVatError(
        res.error?.message ||
          'Không thể gửi yêu cầu xuất Hóa đơn VAT bổ sung lúc này. Vui lòng kiểm tra lại thời hạn hoặc thử lại sau.',
      );
      return;
    }

    setLocalVatRequested(true);
    setVatFormOpen(false);
    setVatSuccess(
      res.data?.invoiceNumber
        ? `Đã phát hành Hóa đơn Điện tử ${res.data.symbol}-${res.data.invoiceNumber} (CQT: ${res.data.cqtCode ?? 'đang cấp mã'}). Bạn có thể tải PDF & XML ngay bên dưới.`
        : 'Đã ghi nhận yêu cầu xuất Hóa đơn Điện tử (VAT) bổ sung thành công!',
    );
    await fetchDocuments();
    if (onVatRequested) {
      await onVatRequested();
    }
  };

  const originalInvoices = useMemo(
    () => einvoices.filter((inv) => inv.invoiceKind === EInvoiceKind.ORIGINAL),
    [einvoices],
  );
  const adjustmentOrReplacementInvoices = useMemo(
    () => einvoices.filter((inv) => inv.invoiceKind !== EInvoiceKind.ORIGINAL),
    [einvoices],
  );
  const receiptsBoxRef = useRef<HTMLDivElement | null>(null);
  const adjustmentsBoxRef = useRef<HTMLDivElement | null>(null);

  const receiptsPagination = usePagination(receipts, {
    initialPageSize: 5,
    resetDeps: [orderCode],
  });
  const adjustmentsPagination = usePagination(adjustmentOrReplacementInvoices, {
    initialPageSize: 5,
    resetDeps: [orderCode],
  });
  const primaryReceipt =
    receipts.find((r) => r.receiptType === ReceiptType.PAYMENT) ??
    receipts.find((r) => r.receiptType === ReceiptType.COD_COLLECTED) ??
    receipts[0] ??
    null;

  const isOrderCancelledOrFailed =
    orderStatus === OrderStatus.CANCELLED ||
    orderStatus === OrderStatus.FAILED_OUT_OF_STOCK;

  const canShowAdditionalVatRequest =
    !isOrderCancelledOrFailed &&
    !localVatRequested &&
    originalInvoices.length === 0 &&
    isDeadlineOpen;

  const urls = buildUrls();

  return (
    <section
      data-testid="order-tax-documents-section"
      className="rounded-[28px] border border-[#B08A4A]/35 bg-[#FBF7EF] p-6 shadow-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
        <div>
          <p className="eyebrow text-[#8A672C]">
            Chứng từ Thanh toán &amp; Thuế · NĐ 123 / TT 78
          </p>
          <h2 className="mt-1 font-editorial text-3xl font-light text-[#1C1410]">
            Biên lai QR &amp; Hóa đơn Điện tử (VAT)
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="download-receipt-pdf-btn"
            disabled={downloadingKey === 'receipt-primary'}
            onClick={() =>
              void handleDownload(
                'receipt-primary',
                urls.receiptPdf(primaryReceipt?.id),
                `bien-lai-${primaryReceipt?.receiptNumber ?? orderCode}.pdf`,
              )
            }
            className="btn btn--gold !px-4 !py-2 !text-xs disabled:opacity-50"
          >
            {downloadingKey === 'receipt-primary'
              ? 'Đang tải Biên lai...'
              : 'Tải Biên lai PDF (QR)'}
          </button>

          {primaryReceipt?.publicVerifyToken ? (
            <Link
              href={`/bien-lai/${encodeURIComponent(primaryReceipt.publicVerifyToken)}`}
              data-testid="verify-receipt-qr-link"
              className="rounded-full border border-[#8A672C]/50 bg-white px-4 py-2 text-[11px] font-medium uppercase tracking-[0.12em] text-[#5C431C] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
            >
              Xác thực QR ({primaryReceipt.receiptNumber})
            </Link>
          ) : null}
        </div>
      </div>

      {docError ? (
        <p
          role="alert"
          data-testid="tax-doc-error"
          className="mt-4 rounded-xl border border-[#8B2E2E]/30 bg-[#FFF5F4] px-3.5 py-2.5 text-xs text-[#8B2E2E]"
        >
          {docError}
        </p>
      ) : null}

      {docSuccess ? (
        <p
          role="status"
          className="mt-4 rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-950"
        >
          {docSuccess}
        </p>
      ) : null}

      {vatSuccess ? (
        <p
          role="status"
          data-testid="vat-request-success"
          className="mt-4 rounded-xl border border-emerald-400/70 bg-emerald-50 px-4 py-3 text-xs font-medium text-emerald-950"
        >
          {vatSuccess}
        </p>
      ) : null}

      {/* Receipts Summary Row (Payment / COD / Refund Vouchers) */}
      <div
        ref={receiptsBoxRef}
        className="mt-4 scroll-mt-28 rounded-2xl border border-[#B08A4A]/25 bg-white p-4 text-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[#8A672C]">
            Biên lai mua hàng &amp; Phiếu hoàn tiền (chữ ký số HMAC-SHA256)
          </p>
          {!paidAt && receipts.length === 0 ? (
            <span className="text-[11px] text-[#7A6A5B]">
              Tự động phát hành sau khi xác nhận thanh toán
            </span>
          ) : null}
        </div>

        {loadingDocs ? (
          <p className="mt-2 text-[#7A6A5B]">Đang kiểm tra chứng từ biên lai &amp; hóa đơn...</p>
        ) : receipts.length === 0 ? (
          <p className="mt-2 text-[#6B5B4C]">
            Biên lai PDF tích hợp mã QR xác thực chống giả mạo sẽ khả dụng ngay khi giao dịch được
            ghi nhận. Bạn vẫn có thể nhấn <strong>Tải Biên lai PDF (QR)</strong> ở trên để kiểm tra
            trực tiếp.
          </p>
        ) : (
          <ul className="mt-3 space-y-2.5">
            {receiptsPagination.pageItems.map((rec) => (
              <li
                key={rec.id}
                data-testid="order-receipt-row"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#B08A4A]/25 bg-[#FBF7EF]/70 px-3.5 py-2.5"
              >
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-semibold text-[#1C1410]">
                      {rec.receiptNumber}
                    </span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                        rec.receiptType === ReceiptType.REFUND_VOUCHER
                          ? 'border-amber-400/70 bg-amber-50 text-amber-950'
                          : 'border-emerald-400/60 bg-emerald-50 text-emerald-900'
                      }`}
                    >
                      {RECEIPT_TYPE_LABELS_VI[rec.receiptType] ?? rec.receiptType}
                    </span>
                  </div>
                  <p className="text-[11px] text-[#6B5B4C]">
                    Số tiền: <strong>{FORMAT_VND(rec.amountVnd)}</strong> · Phát hành{' '}
                    {new Date(rec.paidAt || rec.createdAt).toLocaleString('vi-VN')}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={downloadingKey === `rec-${rec.id}`}
                    onClick={() =>
                      void handleDownload(
                        `rec-${rec.id}`,
                        urls.receiptPdf(rec.id),
                        `bien-lai-${rec.receiptNumber}.pdf`,
                      )
                    }
                    className="rounded-full bg-[#1C1410] px-3 py-1.5 text-[11px] font-medium text-[#EBCF8F] hover:opacity-90 disabled:opacity-50"
                  >
                    {downloadingKey === `rec-${rec.id}` ? 'Đang tải...' : 'Tải PDF'}
                  </button>
                  <Link
                    href={`/bien-lai/${encodeURIComponent(rec.publicVerifyToken)}`}
                    className="rounded-full border border-[#8A672C]/45 bg-white px-3 py-1.5 text-[11px] font-medium text-[#5C431C] hover:bg-[#F4EBDA]"
                  >
                    Mở trang xác thực QR
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        )}
        <PaginationBar
          page={receiptsPagination.page}
          totalPages={receiptsPagination.totalPages}
          totalItems={receiptsPagination.totalItems}
          pageSize={receiptsPagination.pageSize}
          pageSizeOptions={[5, 10]}
          itemLabel="biên lai"
          compact
          scrollTargetRef={receiptsBoxRef}
          ariaLabel="Phân trang danh sách biên lai"
          onPageChange={receiptsPagination.setPage}
          onPageSizeChange={receiptsPagination.setPageSize}
        />
      </div>

      {/* Original E-Invoice Card(s) */}
      {originalInvoices.length > 0 ? (
        <div
          data-testid="original-einvoice-list"
          className="mt-4 space-y-3"
        >
          {originalInvoices.map((inv) => {
            const statusMeta = EINVOICE_STATUS_LABELS_VI[inv.status] ?? {
              label: inv.status,
              badgeClass: 'border-[#B08A4A]/40 bg-white text-[#2B2019]',
            };
            return (
              <article
                key={inv.id}
                data-testid="original-einvoice-card"
                className="rounded-2xl border border-[#B08A4A]/45 bg-white p-4 text-xs shadow-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-[#1C1410] px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-[#EBCF8F]">
                        HĐĐT Gốc (VAT)
                      </span>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 text-[10px] font-medium ${statusMeta.badgeClass}`}
                      >
                        {statusMeta.label}
                      </span>
                    </div>
                    <h3 className="mt-1.5 font-editorial text-2xl font-medium text-[#1C1410]">
                      Ký hiệu <span className="font-mono">{inv.symbol}</span> · Số{' '}
                      <span className="font-mono">{inv.invoiceNumber ?? 'Đang cấp số'}</span>
                    </h3>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-testid="download-einvoice-pdf-btn"
                      disabled={downloadingKey === `einv-pdf-${inv.id}`}
                      onClick={() =>
                        void handleDownload(
                          `einv-pdf-${inv.id}`,
                          urls.einvoicePdf(inv.id),
                          `HDDT-${inv.symbol}-${inv.invoiceNumber ?? inv.orderCode}.pdf`,
                        )
                      }
                      className="rounded-full bg-[#1C1410] px-4 py-1.5 text-[11px] font-medium uppercase tracking-[0.12em] text-[#EBCF8F] hover:opacity-90 disabled:opacity-50"
                    >
                      {downloadingKey === `einv-pdf-${inv.id}`
                        ? 'Đang tải...'
                        : 'Tải HĐĐT gốc (PDF)'}
                    </button>
                    <button
                      type="button"
                      data-testid="download-einvoice-xml-btn"
                      disabled={downloadingKey === `einv-xml-${inv.id}`}
                      onClick={() =>
                        void handleDownload(
                          `einv-xml-${inv.id}`,
                          urls.einvoiceXml(inv.id),
                          `HDDT-${inv.symbol}-${inv.invoiceNumber ?? inv.orderCode}.xml`,
                        )
                      }
                      className="rounded-full border border-[#8A672C]/55 bg-[#FBF7EF] px-4 py-1.5 text-[11px] font-medium uppercase tracking-[0.12em] text-[#5C431C] hover:bg-[#F4EBDA] disabled:opacity-50"
                    >
                      {downloadingKey === `einv-xml-${inv.id}`
                        ? 'Đang tải...'
                        : 'Tải HĐĐT gốc (XML)'}
                    </button>
                  </div>
                </div>

                <dl className="mt-3 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <dt className="text-[10px] uppercase tracking-[0.14em] text-[#7A6A5B]">
                      Mã Cơ quan Thuế (CQT)
                    </dt>
                    <dd
                      data-testid="einvoice-cqt-code"
                      className="mt-0.5 break-all font-mono text-[11px] font-semibold text-[#1C1410]"
                    >
                      {inv.cqtCode || 'Đang đồng bộ CQT'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[10px] uppercase tracking-[0.14em] text-[#7A6A5B]">
                      Mã tra cứu hóa đơn
                    </dt>
                    <dd
                      data-testid="einvoice-lookup-code"
                      className="mt-0.5 font-mono text-[11px] font-semibold text-[#8A672C]"
                    >
                      {inv.lookupCode || '—'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[10px] uppercase tracking-[0.14em] text-[#7A6A5B]">
                      Đơn vị / Người mua
                    </dt>
                    <dd className="mt-0.5 text-[#1C1410]">
                      {inv.buyerCompanyName || inv.buyerFullName || 'Khách hàng lẻ'}
                      {inv.buyerTaxCode ? (
                        <span className="ml-1 font-mono text-[11px] text-[#6B5B4C]">
                          (MST: {inv.buyerTaxCode})
                        </span>
                      ) : null}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[10px] uppercase tracking-[0.14em] text-[#7A6A5B]">
                      Tổng thanh toán (VAT {inv.vatRatePct}%)
                    </dt>
                    <dd className="mt-0.5 font-editorial text-lg font-medium text-[#1C1410]">
                      {FORMAT_VND(inv.grandTotalVnd)}
                    </dd>
                  </div>
                </dl>
              </article>
            );
          })}
        </div>
      ) : null}

      {/* Adjustment / Replacement E-Invoices (RMA Refunds & Corrections) */}
      {adjustmentOrReplacementInvoices.length > 0 ? (
        <div
          ref={adjustmentsBoxRef}
          data-testid="adjustment-einvoice-list"
          className="mt-4 scroll-mt-28 space-y-3"
        >
          <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[#8A672C]">
            Hóa đơn Điều chỉnh / Thay thế liên kết ({adjustmentOrReplacementInvoices.length})
          </p>
          {adjustmentsPagination.pageItems.map((inv) => {
            const kindMeta = EINVOICE_KIND_LABELS_VI[inv.invoiceKind] ?? {
              label: inv.invoiceKind,
              badgeClass: 'border-[#B08A4A]/45 bg-[#F4EBDA] text-[#5C431C]',
            };
            const statusMeta = EINVOICE_STATUS_LABELS_VI[inv.status] ?? {
              label: inv.status,
              badgeClass: 'border-[#B08A4A]/35 bg-white text-[#5C4B41]',
            };
            return (
              <article
                key={inv.id}
                data-testid="adjustment-einvoice-card"
                className="rounded-2xl border border-amber-400/55 bg-[#FFFDF8] p-4 text-xs shadow-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${kindMeta.badgeClass}`}
                      >
                        {kindMeta.label}
                      </span>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 text-[10px] font-medium ${statusMeta.badgeClass}`}
                      >
                        {statusMeta.label}
                      </span>
                    </div>
                    <h4 className="mt-1.5 font-editorial text-xl font-medium text-[#1C1410]">
                      Ký hiệu <span className="font-mono">{inv.symbol}</span> · Số{' '}
                      <span className="font-mono">{inv.invoiceNumber ?? '—'}</span>
                    </h4>
                    {inv.parentSymbol || inv.parentInvoiceNumber ? (
                      <p className="mt-0.5 text-[11px] text-[#6B5B4C]">
                        Tham chiếu HĐĐT gốc:{' '}
                        <code className="font-mono font-semibold text-[#1C1410]">
                          {inv.parentSymbol ?? inv.symbol}-{inv.parentInvoiceNumber ?? '—'}
                        </code>
                        {inv.adjustmentReason ? ` · Lý do: ${inv.adjustmentReason}` : ''}
                      </p>
                    ) : inv.adjustmentReason ? (
                      <p className="mt-0.5 text-[11px] text-[#6B5B4C]">
                        Lý do: {inv.adjustmentReason}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={downloadingKey === `einv-pdf-${inv.id}`}
                      onClick={() =>
                        void handleDownload(
                          `einv-pdf-${inv.id}`,
                          urls.einvoicePdf(inv.id),
                          `HDDT-${inv.invoiceKind}-${inv.symbol}-${inv.invoiceNumber ?? inv.id}.pdf`,
                        )
                      }
                      className="rounded-full bg-[#1C1410] px-3.5 py-1.5 text-[11px] font-medium text-[#EBCF8F] hover:opacity-90 disabled:opacity-50"
                    >
                      {downloadingKey === `einv-pdf-${inv.id}` ? 'Đang tải...' : 'Tải PDF'}
                    </button>
                    <button
                      type="button"
                      disabled={downloadingKey === `einv-xml-${inv.id}`}
                      onClick={() =>
                        void handleDownload(
                          `einv-xml-${inv.id}`,
                          urls.einvoiceXml(inv.id),
                          `HDDT-${inv.invoiceKind}-${inv.symbol}-${inv.invoiceNumber ?? inv.id}.xml`,
                        )
                      }
                      className="rounded-full border border-[#8A672C]/50 bg-white px-3.5 py-1.5 text-[11px] font-medium text-[#5C431C] hover:bg-[#F4EBDA] disabled:opacity-50"
                    >
                      {downloadingKey === `einv-xml-${inv.id}` ? 'Đang tải...' : 'Tải XML'}
                    </button>
                  </div>
                </div>

                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[#B08A4A]/15 pt-2.5 text-[11px]">
                  <span className="text-[#6B5B4C]">
                    Mã CQT:{' '}
                    <code className="font-mono font-semibold text-[#1C1410]">
                      {inv.cqtCode || 'Đang cấp mã'}
                    </code>
                    {inv.lookupCode ? (
                      <>
                        {' · '}Mã tra cứu:{' '}
                        <code className="font-mono font-semibold text-[#8A672C]">
                          {inv.lookupCode}
                        </code>
                      </>
                    ) : null}
                  </span>
                  <span className="font-editorial text-base font-semibold text-[#1C1410]">
                    Giá trị điều chỉnh: {FORMAT_VND(inv.grandTotalVnd)}
                  </span>
                </div>
              </article>
            );
          })}
          <PaginationBar
            page={adjustmentsPagination.page}
            totalPages={adjustmentsPagination.totalPages}
            totalItems={adjustmentsPagination.totalItems}
            pageSize={adjustmentsPagination.pageSize}
            pageSizeOptions={[5, 10]}
            itemLabel="hóa đơn điều chỉnh"
            compact
            scrollTargetRef={adjustmentsBoxRef}
            ariaLabel="Phân trang hóa đơn điều chỉnh"
            onPageChange={adjustmentsPagination.setPage}
            onPageSizeChange={adjustmentsPagination.setPageSize}
          />
        </div>
      ) : null}

      {/* Post-Order Additional VAT Invoice Request Form (when deadline open & not yet requested) */}
      {canShowAdditionalVatRequest ? (
        <div
          data-testid="additional-vat-request-box"
          className="mt-4 rounded-2xl border border-[#B08A4A]/40 bg-white p-4 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-medium text-[#1C1410]">
                Yêu cầu xuất hóa đơn VAT bổ sung
              </p>
              {deadlineMs && nowMs !== null ? (
                <p
                  data-testid="vat-deadline-countdown"
                  className="mt-0.5 text-[11px] text-[#8A672C]"
                >
                  Còn <strong>{formatRemainingCountdownVi(deadlineMs, nowMs)}</strong> để gửi yêu
                  cầu xuất hóa đơn (hạn chót {new Date(deadlineMs).toLocaleString('vi-VN')}).
                </p>
              ) : null}
            </div>
            <button
              type="button"
              data-testid="toggle-additional-vat-form-btn"
              onClick={() => {
                setVatError(null);
                setVatFormOpen((prev) => !prev);
              }}
              className="rounded-full border border-[#1C1410] bg-[#1C1410] px-4 py-1.5 text-[11px] font-medium uppercase tracking-[0.12em] text-[#EBCF8F] transition-opacity hover:opacity-90"
            >
              {vatFormOpen ? 'Thu gọn biểu mẫu' : 'Yêu cầu xuất hóa đơn VAT bổ sung'}
            </button>
          </div>

          {vatFormOpen ? (
            <form
              onSubmit={handleSubmitVatRequest}
              data-testid="additional-vat-request-form"
              className="mt-4 space-y-3.5 border-t border-[#B08A4A]/20 pt-4"
            >
              <div className="inline-flex rounded-full border border-[#B08A4A]/40 bg-[#FBF7EF] p-1 text-xs">
                <button
                  type="button"
                  onClick={() => setVatBuyerType(BuyerVatType.CORPORATE)}
                  className={`rounded-full px-3.5 py-1 font-medium transition-colors ${
                    vatBuyerType === BuyerVatType.CORPORATE
                      ? 'bg-[#1C1410] text-[#EBCF8F]'
                      : 'text-[#5C4B41]'
                  }`}
                >
                  Doanh nghiệp / Tổ chức
                </button>
                <button
                  type="button"
                  onClick={() => setVatBuyerType(BuyerVatType.PERSONAL)}
                  className={`rounded-full px-3.5 py-1 font-medium transition-colors ${
                    vatBuyerType === BuyerVatType.PERSONAL
                      ? 'bg-[#1C1410] text-[#EBCF8F]'
                      : 'text-[#5C4B41]'
                  }`}
                >
                  Cá nhân
                </button>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-xs">
                  <span className="text-[#5C4B41]">
                    Mã số thuế (MST){' '}
                    {vatBuyerType === BuyerVatType.CORPORATE ? '*' : '(tùy chọn)'}
                  </span>
                  <input
                    type="text"
                    value={vatTaxCode}
                    onChange={(e) => setVatTaxCode(e.target.value)}
                    placeholder="0109998888 hoặc 0109998888-001"
                    data-testid="additional-vat-mst-input"
                    className={`mt-1 w-full rounded-xl border bg-[#FBF7EF]/50 px-3 py-2 font-mono text-sm text-[#1C1410] outline-none ${
                      liveMstValidation
                        ? liveMstValidation.valid
                          ? 'border-emerald-600/60'
                          : 'border-[#8B2E2E]/60'
                        : 'border-[#B08A4A]/35 focus:border-[#8A672C]'
                    }`}
                  />
                  {liveMstValidation ? (
                    <span
                      className={`mt-1 block text-[11px] ${
                        liveMstValidation.valid
                          ? 'font-medium text-emerald-800'
                          : 'text-[#8B2E2E]'
                      }`}
                    >
                      {liveMstValidation.valid
                        ? `✓ MST hợp lệ: ${liveMstValidation.normalized}`
                        : liveMstValidation.error}
                    </span>
                  ) : null}
                </label>

                {vatBuyerType === BuyerVatType.CORPORATE ? (
                  <label className="text-xs">
                    <span className="text-[#5C4B41]">Tên công ty / Đơn vị *</span>
                    <input
                      type="text"
                      value={vatCompanyName}
                      onChange={(e) => setVatCompanyName(e.target.value)}
                      placeholder="Công ty TNHH Thời Trang Việt Nam"
                      data-testid="additional-vat-company-input"
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/50 px-3 py-2 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                    />
                  </label>
                ) : (
                  <label className="text-xs">
                    <span className="text-[#5C4B41]">Họ tên người mua *</span>
                    <input
                      type="text"
                      value={vatFullName}
                      onChange={(e) => setVatFullName(e.target.value)}
                      placeholder="Nguyễn Minh Anh"
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/50 px-3 py-2 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                    />
                  </label>
                )}

                {vatBuyerType === BuyerVatType.CORPORATE ? (
                  <label className="text-xs">
                    <span className="text-[#5C4B41]">Họ tên người mua hàng</span>
                    <input
                      type="text"
                      value={vatFullName}
                      onChange={(e) => setVatFullName(e.target.value)}
                      placeholder="Nguyễn Minh Anh"
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/50 px-3 py-2 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                    />
                  </label>
                ) : null}

                <label className="text-xs">
                  <span className="text-[#5C4B41]">Email nhận hóa đơn PDF &amp; XML</span>
                  <input
                    type="email"
                    value={vatInvoiceEmail}
                    onChange={(e) => setVatInvoiceEmail(e.target.value)}
                    placeholder="ketoan@congty.vn"
                    data-testid="additional-vat-email-input"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/50 px-3 py-2 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                  />
                </label>

                <label className="text-xs sm:col-span-2">
                  <span className="text-[#5C4B41]">Địa chỉ ghi trên hóa đơn VAT</span>
                  <input
                    type="text"
                    value={vatTaxAddress}
                    onChange={(e) => setVatTaxAddress(e.target.value)}
                    placeholder="18 Hàng Trống, Hoàn Kiếm, Hà Nội"
                    data-testid="additional-vat-address-input"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/50 px-3 py-2 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                  />
                </label>
              </div>

              {vatError ? (
                <p
                  role="alert"
                  data-testid="additional-vat-error"
                  className="rounded-xl border border-[#8B2E2E]/30 bg-[#FFF5F4] px-3 py-2 text-xs text-[#8B2E2E]"
                >
                  {vatError}
                </p>
              ) : null}

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setVatFormOpen(false)}
                  className="rounded-full border border-[#8A672C]/40 px-4 py-2 text-xs text-[#5C431C]"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={submittingVat}
                  data-testid="additional-vat-submit-btn"
                  className="btn btn--gold !px-5 !py-2 !text-xs disabled:opacity-50"
                >
                  {submittingVat ? 'Đang phát hành HĐĐT...' : 'Gửi yêu cầu xuất HĐĐT'}
                </button>
              </div>
            </form>
          ) : null}
        </div>
      ) : localVatRequested && originalInvoices.length === 0 ? (
        <div className="mt-4 rounded-2xl border border-[#B08A4A]/30 bg-white/80 px-4 py-3 text-xs text-[#5C4B41]">
          <strong className="text-[#1C1410]">Đã ghi nhận yêu cầu xuất Hóa đơn VAT</strong>
          {buyerVatInfo?.companyName || buyerVatInfo?.taxCode ? (
            <span>
              {' '}
              ({buyerVatInfo.companyName || buyerVatInfo.fullName}
              {buyerVatInfo.taxCode ? ` · MST: ${buyerVatInfo.taxCode}` : ''})
            </span>
          ) : null}
          . Hệ thống sẽ tự động cấp số &amp; gửi mã CQT qua email ngay sau khi đơn hoàn tất thanh
          toán.
        </div>
      ) : null}
    </section>
  );
}
