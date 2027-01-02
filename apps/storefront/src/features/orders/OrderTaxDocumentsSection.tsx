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
  PaymentMethod,
  ReceiptType,
  validateVietnamTaxCode,
  type BuyerVatInfo,
  type EInvoiceDTO,
  type PaymentReceiptDTO,
  type PaymentReceiptLineItem,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { apiDownloadFile, apiFetch, getStoredSession } from '@/lib/api-client';
import { FORMAT_VND } from '@/lib/catalog-data';
import {
  buildTryVibeReceiptViewModelFromDto,
  TryVibeReceiptPreviewModal,
  type TryVibeReceiptViewModel,
} from './TryVibeReceiptDocumentView';

export interface OrderTaxDocumentsSectionProps {
  mode: 'detail' | 'lookup';
  orderCode: string;
  orderStatus: OrderStatus;
  paymentMethod?: string;
  createdAt: string;
  paidAt?: string | null;
  vatInvoiceRequested?: boolean;
  buyerVatInfo?: BuyerVatInfo | null;
  vatRequestDeadlineAt?: string | null;
  defaultBuyerName?: string;
  defaultBuyerPhone?: string | null;
  defaultBuyerEmail?: string | null;
  defaultBuyerAddress?: string;
  fallbackItems?: ReadonlyArray<PaymentReceiptLineItem>;
  orderSubtotalVnd?: number | null;
  orderDiscountVnd?: number | null;
  orderShippingFeeVnd?: number | null;
  /** Required when `mode === 'lookup'` for verified public document access. */
  lookupContact?: string;
  /** Monotonic trigger bumped when parent receives realtime order/tax updates. */
  refreshTrigger?: number;
  /** Callback invoked after a post-order VAT request succeeds so parent can refresh order state. */
  onVatRequested?: () => void | Promise<void>;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface Warranty365Status {
  state: 'inactive' | 'pending' | 'active' | 'expired';
  remainingWarrantyDays: number;
  remainingExchangeDays: number;
  expiresAtIso: string | null;
}

export function computeWarranty365Status(
  status: OrderStatus,
  deliveredAt?: string | null,
  fallbackIso?: string | null,
  nowMs: number = Date.now(),
): Warranty365Status {
  if (
    status === OrderStatus.CANCELLED ||
    status === OrderStatus.FAILED_OUT_OF_STOCK ||
    status === OrderStatus.LATE_PAYMENT_NEEDS_REFUND
  ) {
    return {
      state: 'inactive',
      remainingWarrantyDays: 0,
      remainingExchangeDays: 0,
      expiresAtIso: null,
    };
  }
  const isDelivered =
    status === OrderStatus.DELIVERED || status === OrderStatus.COMPLETED;
  if (!isDelivered) {
    return {
      state: 'pending',
      remainingWarrantyDays: 365,
      remainingExchangeDays: 14,
      expiresAtIso: null,
    };
  }
  const parsedDelivered = deliveredAt ? Date.parse(deliveredAt) : NaN;
  const parsedFallback = fallbackIso ? Date.parse(fallbackIso) : NaN;
  const baseMs = Number.isFinite(parsedDelivered)
    ? parsedDelivered
    : parsedFallback;
  if (!Number.isFinite(baseMs)) {
    return {
      state: 'active',
      remainingWarrantyDays: 0,
      remainingExchangeDays: 0,
      expiresAtIso: null,
    };
  }
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const elapsedDays = Math.max(0, Math.floor((safeNowMs - baseMs) / MS_PER_DAY));
  const remainingWarrantyDays = Math.max(0, 365 - elapsedDays);
  const remainingExchangeDays = Math.max(0, 14 - elapsedDays);
  const expiresAtIso = new Date(baseMs + 365 * MS_PER_DAY).toISOString();
  return {
    state: remainingWarrantyDays > 0 ? 'active' : 'expired',
    remainingWarrantyDays,
    remainingExchangeDays,
    expiresAtIso,
  };
}

const RECEIPT_TYPE_LABELS_VI: Record<string, string> = {
  [ReceiptType.PAYMENT]: 'Biên lai Bán hàng',
  [ReceiptType.COD_COLLECTED]: 'Biên lai Thu hộ COD',
  [ReceiptType.REFUND_VOUCHER]: 'Biên lai Hoàn tiền (RMA)',
};

const EINVOICE_KIND_LABELS_VI: Record<string, { label: string; badgeClass: string }> = {
  [EInvoiceKind.ORIGINAL]: {
    label: 'HĐĐT GTGT Gốc',
    badgeClass: 'border-[#111111] bg-[#111111] text-[#FFFFFF]',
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
    badgeClass: 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]',
  },
  [EInvoiceStatus.DRAFT]: {
    label: 'Bản nháp',
    badgeClass: 'border-[#E5E5E3] bg-[#FFFFFF] text-[#666660]',
  },
  [EInvoiceStatus.ISSUED_XML]: {
    label: 'Đã tạo XML TT 78',
    badgeClass: 'border-sky-300 bg-sky-50 text-sky-900',
  },
  [EInvoiceStatus.CQT_SIGNED]: {
    label: 'Đã cấp mã CQT',
    badgeClass: 'border-[#15803D]/35 bg-[#F0FDF4] text-[#15803D]',
  },
  [EInvoiceStatus.SENT_TO_BUYER]: {
    label: 'Đã cấp mã CQT & gửi Email',
    badgeClass: 'border-[#15803D]/40 bg-[#F0FDF4] text-[#15803D]',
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
    badgeClass: 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]',
  },
};

function extractReceiptsFromPayload(payload: unknown): PaymentReceiptDTO[] {
  if (Array.isArray(payload)) {
    return payload as PaymentReceiptDTO[];
  }
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.receipts)) {
      return rec.receipts as PaymentReceiptDTO[];
    }
    if (Array.isArray(rec.items)) {
      return rec.items as PaymentReceiptDTO[];
    }
  }
  return [];
}

function extractEinvoicesFromPayload(payload: unknown): EInvoiceDTO[] {
  if (Array.isArray(payload)) {
    return payload as EInvoiceDTO[];
  }
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.einvoices)) {
      return rec.einvoices as EInvoiceDTO[];
    }
    if (Array.isArray(rec.items)) {
      return rec.items as EInvoiceDTO[];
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
  paymentMethod = '',
  createdAt,
  paidAt,
  vatInvoiceRequested = false,
  buyerVatInfo = null,
  vatRequestDeadlineAt = null,
  defaultBuyerName = '',
  defaultBuyerPhone = null,
  defaultBuyerEmail = null,
  defaultBuyerAddress = '',
  fallbackItems,
  orderSubtotalVnd = null,
  orderDiscountVnd = null,
  orderShippingFeeVnd = null,
  lookupContact = '',
  refreshTrigger = 0,
  onVatRequested,
}: OrderTaxDocumentsSectionProps) {
  const [receipts, setReceipts] = useState<PaymentReceiptDTO[]>([]);
  const [einvoices, setEinvoices] = useState<EInvoiceDTO[]>([]);
  const [loadingDocs, setLoadingDocs] = useState(true);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const [docError, setDocError] = useState<string | null>(null);
  const [docSuccess, setDocSuccess] = useState<string | null>(null);

  // Soft receipt preview modal state
  const [previewReceiptDto, setPreviewReceiptDto] =
    useState<PaymentReceiptDTO | null>(null);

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
  const [serverVatDeadlineIso, setServerVatDeadlineIso] = useState<string | null>(
    vatRequestDeadlineAt,
  );
  const [nowMs, setNowMs] = useState<number | null>(null);

  const vatFormContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setNowMs(Date.now());
  }, []);

  useEffect(() => {
    setLocalVatRequested(vatInvoiceRequested);
  }, [vatInvoiceRequested]);

  useEffect(() => {
    setServerVatDeadlineIso(vatRequestDeadlineAt);
  }, [vatRequestDeadlineAt]);

  const effectiveDeadlineIso = useMemo(() => {
    if (serverVatDeadlineIso) return serverVatDeadlineIso;
    const createdMs = Date.parse(createdAt);
    if (!Number.isFinite(createdMs)) return null;
    return new Date(createdMs + 24 * 60 * 60 * 1000).toISOString();
  }, [createdAt, serverVatDeadlineIso]);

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
        hasJwt: false,
        receiptsList: `/bff/v1/storefront/orders/lookup/receipts?${qs}`,
        receiptPdf: (rec?: PaymentReceiptDTO | null) =>
          `/bff/v1/storefront/orders/lookup/receipt-pdf?${qs}${rec?.id ? `&receiptId=${encodeURIComponent(rec.id)}` : ''}`,
        receiptPdfFallback: (rec?: PaymentReceiptDTO | null) =>
          `/bff/v1/storefront/orders/lookup/receipt-pdf?${qs}${rec?.id ? `&receiptId=${encodeURIComponent(rec.id)}` : ''}`,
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
      hasJwt,
      receiptsList: `${prefix}/receipts`,
      receiptPdf: (rec?: PaymentReceiptDTO | null) =>
        hasJwt && rec?.receiptNumber
          ? `${prefix}/receipts/${encodeURIComponent(rec.receiptNumber)}/pdf`
          : `${prefix}/receipt-pdf${rec?.id ? `?receiptId=${encodeURIComponent(rec.id)}` : ''}`,
      receiptPdfFallback: (rec?: PaymentReceiptDTO | null) =>
        `${prefix}/receipt-pdf${rec?.id ? `?receiptId=${encodeURIComponent(rec.id)}` : ''}`,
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
      apiFetch<unknown>(urls.receiptsList, {
        skipAuthRefresh: urls.skipAuthRefresh,
      }),
      apiFetch<unknown>(urls.einvoiceList, {
        skipAuthRefresh: urls.skipAuthRefresh,
      }),
    ]);

    if (receiptRes.ok && receiptRes.data) {
      setReceipts(extractReceiptsFromPayload(receiptRes.data));
      if (typeof receiptRes.data === 'object' && !Array.isArray(receiptRes.data)) {
        const recObj = receiptRes.data as Record<string, unknown>;
        if (typeof recObj.vatInvoiceRequested === 'boolean') {
          setLocalVatRequested((prev) => prev || Boolean(recObj.vatInvoiceRequested));
        }
        if (typeof recObj.vatRequestDeadlineAt === 'string') {
          setServerVatDeadlineIso(recObj.vatRequestDeadlineAt);
        }
      }
    } else {
      setReceipts([]);
    }

    const einvoicesFromSeparate =
      einvoiceRes.ok && einvoiceRes.data
        ? extractEinvoicesFromPayload(einvoiceRes.data)
        : [];
    const einvoicesFromCombined =
      receiptRes.ok &&
      receiptRes.data &&
      typeof receiptRes.data === 'object' &&
      !Array.isArray(receiptRes.data) &&
      Array.isArray((receiptRes.data as Record<string, unknown>).einvoices)
        ? extractEinvoicesFromPayload(receiptRes.data)
        : [];

    setEinvoices(
      einvoicesFromSeparate.length > 0
        ? einvoicesFromSeparate
        : einvoicesFromCombined,
    );

    setLoadingDocs(false);
  }, [buildUrls, lookupContact, mode]);

  useEffect(() => {
    void fetchDocuments();
  }, [fetchDocuments, orderStatus, paidAt, refreshTrigger]);

  const handleDownload = async (
    key: string,
    url: string,
    fallbackFilename: string,
    secondaryFallbackUrl?: string,
  ) => {
    setDownloadingKey(key);
    setDocError(null);
    setDocSuccess(null);

    const urls = buildUrls();
    let res = await apiDownloadFile(url, fallbackFilename, {
      skipAuthRefresh: urls.skipAuthRefresh,
    });

    if (!res.ok && secondaryFallbackUrl && secondaryFallbackUrl !== url) {
      res = await apiDownloadFile(secondaryFallbackUrl, fallbackFilename, {
        skipAuthRefresh: urls.skipAuthRefresh,
      });
    }

    setDownloadingKey(null);
    if (!res.ok) {
      setDocError(
        res.error?.message ||
          'Chứng từ chưa sẵn sàng để tải xuống. Biên lai sẽ tự động tạo ngay khi đơn hàng hoàn tất thanh toán.',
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

  const handleOpenVatRequestForm = () => {
    setVatError(null);
    setVatFormOpen(true);
    window.setTimeout(() => {
      vatFormContainerRef.current?.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
      });
    }, 60);
  };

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
          'Thông tin hóa đơn VAT chưa hợp lệ. Vui lòng kiểm tra Mã số thuế (10 số hoặc 10-3 số) và tên đơn vị.',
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
          'Không thể gửi yêu cầu xuất Hóa đơn VAT bổ sung lúc này. Vui lòng kiểm tra lại thời hạn 24h hoặc thử lại sau.',
      );
      return;
    }

    setLocalVatRequested(true);
    setVatFormOpen(false);
    setVatSuccess(
      res.data?.invoiceNumber
        ? `Đã phát hành Hóa đơn Điện tử GTGT ${res.data.symbol}-${res.data.invoiceNumber} (CQT: ${res.data.cqtCode ?? 'đang cấp mã'}). Bạn có thể tải PDF & XML ngay bên dưới.`
        : 'Đã ghi nhận yêu cầu xuất Hóa đơn Điện tử GTGT (VAT) thành công!',
    );
    await fetchDocuments();
    if (onVatRequested) {
      await onVatRequested();
    }
  };

  const saleReceipts = useMemo(
    () => receipts.filter((r) => r.receiptType !== ReceiptType.REFUND_VOUCHER),
    [receipts],
  );
  const refundReceipts = useMemo(
    () => receipts.filter((r) => r.receiptType === ReceiptType.REFUND_VOUCHER),
    [receipts],
  );

  const originalInvoices = useMemo(
    () => einvoices.filter((inv) => inv.invoiceKind === EInvoiceKind.ORIGINAL),
    [einvoices],
  );
  const adjustmentOrReplacementInvoices = useMemo(
    () => einvoices.filter((inv) => inv.invoiceKind !== EInvoiceKind.ORIGINAL),
    [einvoices],
  );

  const saleReceiptsBoxRef = useRef<HTMLDivElement | null>(null);
  const originalInvoicesBoxRef = useRef<HTMLDivElement | null>(null);
  const refundReceiptsBoxRef = useRef<HTMLDivElement | null>(null);
  const adjustmentsBoxRef = useRef<HTMLDivElement | null>(null);

  const saleReceiptsPagination = usePagination(saleReceipts, {
    initialPageSize: 5,
    resetDeps: [orderCode],
  });
  const originalInvoicesPagination = usePagination(originalInvoices, {
    initialPageSize: 5,
    resetDeps: [orderCode],
  });
  const refundReceiptsPagination = usePagination(refundReceipts, {
    initialPageSize: 5,
    resetDeps: [orderCode],
  });
  const adjustmentsPagination = usePagination(adjustmentOrReplacementInvoices, {
    initialPageSize: 5,
    resetDeps: [orderCode],
  });

  const primarySaleReceipt =
    saleReceipts.find((r) => r.receiptType === ReceiptType.PAYMENT) ??
    saleReceipts.find((r) => r.receiptType === ReceiptType.COD_COLLECTED) ??
    saleReceipts[0] ??
    null;

  const isOrderCancelledOrFailed =
    orderStatus === OrderStatus.CANCELLED ||
    orderStatus === OrderStatus.FAILED_OUT_OF_STOCK;

  const isCodOrder = paymentMethod.trim().toUpperCase() === PaymentMethod.COD;

  const canShowAdditionalVatRequest =
    !isOrderCancelledOrFailed &&
    !localVatRequested &&
    originalInvoices.length === 0 &&
    isDeadlineOpen;

  const previewViewModel = useMemo<TryVibeReceiptViewModel | null>(() => {
    if (!previewReceiptDto) return null;
    return buildTryVibeReceiptViewModelFromDto(previewReceiptDto, {
      buyerName: defaultBuyerName || null,
      buyerPhone: defaultBuyerPhone || null,
      buyerEmail: defaultBuyerEmail || null,
      buyerAddress: defaultBuyerAddress || null,
      buyerVatInfo,
      parentReceiptNumber:
        previewReceiptDto.receiptType === ReceiptType.REFUND_VOUCHER
          ? primarySaleReceipt?.receiptNumber ?? null
          : null,
      fallbackItems,
      subtotalVnd: orderSubtotalVnd,
      discountVnd: orderDiscountVnd,
      shippingFeeVnd: orderShippingFeeVnd,
    });
  }, [
    buyerVatInfo,
    defaultBuyerAddress,
    defaultBuyerEmail,
    defaultBuyerName,
    defaultBuyerPhone,
    fallbackItems,
    orderDiscountVnd,
    orderShippingFeeVnd,
    orderSubtotalVnd,
    previewReceiptDto,
    primarySaleReceipt?.receiptNumber,
  ]);

  const urls = buildUrls();

  const renderSaleReceiptCard = (rec: PaymentReceiptDTO) => (
    <article
      key={rec.id}
      data-testid="order-receipt-row"
      className="flex flex-col justify-between rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-4 text-xs shadow-xs"
    >
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E5E3] pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.1em] text-[#111111]">
              {RECEIPT_TYPE_LABELS_VI[rec.receiptType] ?? 'Biên lai Bán hàng'}
            </span>
            <span className="whitespace-nowrap rounded-lg border border-[#15803D]/35 bg-[#F0FDF4] px-2.5 py-0.5 text-[10px] font-semibold text-[#15803D]">
              ĐÃ THANH TOÁN ✓
            </span>
          </div>
          <Link
            href={`/bien-lai/${encodeURIComponent(rec.publicVerifyToken)}`}
            data-testid="verify-receipt-qr-link"
            className="whitespace-nowrap font-mono text-[10.5px] font-semibold text-[#111111] underline underline-offset-4 hover:text-[#666660]"
          >
            Xác thực QR →
          </Link>
        </div>

        <h3 className="mt-2.5 text-lg font-semibold tracking-tight text-[#111111]">
          Số biên lai <span className="font-mono whitespace-nowrap tabular-nums">{rec.receiptNumber}</span>
        </h3>
        <p className="mt-1 text-[11px] tabular-nums text-[#666660]">
          Số tiền thanh toán:{' '}
          <strong className="whitespace-nowrap font-mono text-sm text-[#111111]">
            {FORMAT_VND(rec.amountVnd)}
          </strong>{' '}
          · Ngày thanh toán{' '}
          <span className="whitespace-nowrap tabular-nums">
            {new Date(rec.paidAt || rec.createdAt).toLocaleString('vi-VN')}
          </span>
        </p>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2 pt-1">
        <button
          type="button"
          data-testid="preview-soft-receipt-btn"
          onClick={() => setPreviewReceiptDto(rec)}
          className="whitespace-nowrap rounded-lg bg-[#111111] px-4 py-2 text-[11px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#27272A]"
        >
          Xem biên lai bản mềm
        </button>

        <button
          type="button"
          data-testid="download-receipt-pdf-btn"
          disabled={downloadingKey === `rec-${rec.id}`}
          onClick={() =>
            void handleDownload(
              `rec-${rec.id}`,
              urls.receiptPdf(rec),
              `Bien-lai-TryVibe-${rec.receiptNumber}.pdf`,
              urls.receiptPdfFallback(rec),
            )
          }
          className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-2 text-[11px] font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5] disabled:opacity-50"
        >
          {downloadingKey === `rec-${rec.id}`
            ? 'Đang tải...'
            : 'Tải Biên lai (PDF)'}
        </button>

        {canShowAdditionalVatRequest && rec.id === primarySaleReceipt?.id ? (
          <button
            type="button"
            data-testid="request-vat-einvoice-btn"
            onClick={handleOpenVatRequestForm}
            className="whitespace-nowrap rounded-lg border border-[#D4D4D0] bg-[#F6F6F5] px-3.5 py-2 text-[11px] font-semibold text-[#111111] transition-colors hover:bg-[#111111] hover:text-[#FFFFFF]"
          >
            Yêu cầu xuất Hóa đơn VAT
          </button>
        ) : null}
      </div>
    </article>
  );

  const renderOriginalEinvoiceCard = (inv: EInvoiceDTO) => {
    const statusMeta = EINVOICE_STATUS_LABELS_VI[inv.status] ?? {
      label: inv.status,
      badgeClass: 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111]',
    };
    return (
      <article
        key={inv.id}
        data-testid="original-einvoice-card"
        className="flex flex-col justify-between rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-4 text-xs shadow-xs"
      >
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E5E3] pb-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="whitespace-nowrap rounded-lg bg-[#111111] px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-[#FFFFFF]">
                Hóa đơn điện tử GTGT
              </span>
              <span
                className={`whitespace-nowrap rounded-lg border px-2.5 py-0.5 text-[10px] font-medium ${statusMeta.badgeClass}`}
              >
                {statusMeta.label}
              </span>
            </div>
            {inv.lookupCode ? (
              <span
                data-testid="einvoice-lookup-code"
                className="whitespace-nowrap font-mono text-[10.5px] font-semibold text-[#111111]"
              >
                Tra cứu: {inv.lookupCode}
              </span>
            ) : null}
          </div>

          <h3 className="mt-2.5 text-lg font-semibold tracking-tight text-[#111111]">
            Ký hiệu <span className="font-mono whitespace-nowrap">{inv.symbol}</span> · Số{' '}
            <span className="font-mono whitespace-nowrap tabular-nums">
              {inv.invoiceNumber ?? 'Đang cấp số'}
            </span>
          </h3>

          <dl className="mt-2.5 grid gap-2 sm:grid-cols-2">
            <div>
              <dt className="text-[10px] uppercase tracking-[0.12em] text-[#666660]">
                Mã Cơ quan Thuế (CQT)
              </dt>
              <dd
                data-testid="einvoice-cqt-code"
                className="mt-0.5 break-all font-mono text-[11px] font-semibold text-[#111111]"
              >
                {inv.cqtCode || 'Đang đồng bộ CQT'}
              </dd>
            </div>
            <div>
              <dt className="text-[10px] uppercase tracking-[0.12em] text-[#666660]">
                Tổng thanh toán (VAT {inv.vatRatePct}%)
              </dt>
              <dd className="mt-0.5 whitespace-nowrap font-mono text-sm font-bold tabular-nums text-[#111111]">
                {FORMAT_VND(inv.grandTotalVnd)}
              </dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-[10px] uppercase tracking-[0.12em] text-[#666660]">
                Đơn vị / Người mua
              </dt>
              <dd
                title={inv.buyerCompanyName || inv.buyerFullName || 'Khách hàng lẻ'}
                className="mt-0.5 truncate text-[#111111]"
              >
                {inv.buyerCompanyName || inv.buyerFullName || 'Khách hàng lẻ'}
                {inv.buyerTaxCode ? (
                  <span className="ml-1 font-mono text-[11px] text-[#666660]">
                    (MST: {inv.buyerTaxCode})
                  </span>
                ) : null}
              </dd>
            </div>
          </dl>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2 pt-1">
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
            className="whitespace-nowrap rounded-lg bg-[#111111] px-4 py-2 text-[11px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#27272A] disabled:opacity-50"
          >
            {downloadingKey === `einv-pdf-${inv.id}` ? 'Đang tải...' : 'Tải PDF'}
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
            className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-2 text-[11px] font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5] disabled:opacity-50"
          >
            {downloadingKey === `einv-xml-${inv.id}` ? 'Đang tải...' : 'Tải XML'}
          </button>
        </div>
      </article>
    );
  };

  return (
    <section
      id="order-tax-documents"
      data-testid="order-tax-documents-section"
      className="scroll-mt-28 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#E5E5E3] pb-4">
        <div>
          <p className="eyebrow text-[#666660]">
            Chứng từ Thanh toán &amp; Thuế · TryVibe Fashion Store
          </p>
          <h2 className="mt-1 text-2xl font-semibold tracking-tight text-[#111111]">
            Biên lai Bán hàng (BL) &amp; Hóa đơn Điện tử GTGT
          </h2>
        </div>

        {primarySaleReceipt ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setPreviewReceiptDto(primarySaleReceipt)}
              className="whitespace-nowrap rounded-lg bg-[#111111] px-4 py-2 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#27272A]"
            >
              Xem biên lai bản mềm
            </button>
          </div>
        ) : null}
      </div>

      {docError ? (
        <p
          role="alert"
          data-testid="tax-doc-error"
          className="mt-4 rounded-lg border border-[#C81E1E]/30 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#C81E1E]"
        >
          {docError}
        </p>
      ) : null}

      {docSuccess ? (
        <p
          role="status"
          className="mt-4 rounded-lg border border-[#15803D]/35 bg-[#F0FDF4] px-3.5 py-2.5 text-xs text-[#15803D]"
        >
          {docSuccess}
        </p>
      ) : null}

      {vatSuccess ? (
        <p
          role="status"
          data-testid="vat-request-success"
          className="mt-4 rounded-lg border border-[#15803D]/40 bg-[#F0FDF4] px-4 py-3 text-xs font-medium text-[#15803D]"
        >
          {vatSuccess}
        </p>
      ) : null}

      {loadingDocs ? (
        <div className="mt-4 rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-4 text-xs text-[#666660]">
          Đang kiểm tra chứng từ biên lai bản mềm &amp; hóa đơn điện tử...
        </div>
      ) : receipts.length === 0 ? (
        /* STATE 1: Pending payment / Uncollected COD (0 receipts issued yet) */
        <div
          data-testid="tax-doc-pending-notice"
          className="mt-4 rounded-xl border border-dashed border-[#D4D4D0] bg-[#FFFFFF] p-5 text-xs text-[#666660]"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-[#111111]">
              {isOrderCancelledOrFailed
                ? 'Không phát sinh chứng từ thu'
                : isCodOrder
                  ? 'Chờ giao hàng & thu tiền COD'
                  : paidAt
                    ? 'Đang đồng bộ biên lai bản mềm'
                    : 'Chờ hoàn tất thanh toán'}
            </span>
          </div>
          <p className="mt-2.5 leading-relaxed text-[#111111]">
            {isOrderCancelledOrFailed ? (
              <>
                Đơn hàng đã hủy trước khi phát sinh giao dịch thu tiền nên không phát hành
                biên lai thanh toán.
              </>
            ) : isCodOrder ? (
              <>
                <strong>Đơn hàng thu hộ (COD):</strong> Biên lai bán hàng bản mềm (
                <code>BL-...</code>) kèm mã QR chống giả mạo sẽ được hệ thống tự động phát hành
                và gửi qua email ngay sau khi đơn vị vận chuyển giao hàng và xác nhận thu tiền
                COD thành công.
              </>
            ) : (
              <>
                Biên lai bán hàng bản mềm (<code>BL-...</code>) tích hợp chữ ký số HMAC-SHA256
                sẽ được hệ thống tự động phát hành ngay sau khi giao dịch thanh toán của bạn hoàn
                tất.
              </>
            )}
          </p>
        </div>
      ) : originalInvoices.length > 0 ? (
        /* STATE 3: Parallel Sale Receipt (BL-...) & VAT E-Invoice (1C26TTR-...) */
        <div
          ref={saleReceiptsBoxRef}
          data-testid="parallel-receipt-einvoice-grid"
          className="mt-4 scroll-mt-28 space-y-3"
        >
          <div
            ref={originalInvoicesBoxRef}
            data-testid="original-einvoice-list"
            className="grid gap-4 lg:grid-cols-2"
          >
            {saleReceiptsPagination.pageItems.map((rec) => renderSaleReceiptCard(rec))}
            {originalInvoicesPagination.pageItems.map((inv) =>
              renderOriginalEinvoiceCard(inv),
            )}
          </div>
          {saleReceipts.length > 5 ? (
            <PaginationBar
              page={saleReceiptsPagination.page}
              totalPages={saleReceiptsPagination.totalPages}
              totalItems={saleReceiptsPagination.totalItems}
              pageSize={saleReceiptsPagination.pageSize}
              pageSizeOptions={[5, 10, 20, 50]}
              itemLabel="biên lai bán hàng"
              compact
              scrollTargetRef={saleReceiptsBoxRef}
              ariaLabel="Phân trang danh sách biên lai bán hàng"
              onPageChange={saleReceiptsPagination.setPage}
              onPageSizeChange={saleReceiptsPagination.setPageSize}
            />
          ) : null}
          <PaginationBar
            page={originalInvoicesPagination.page}
            totalPages={originalInvoicesPagination.totalPages}
            totalItems={originalInvoicesPagination.totalItems}
            pageSize={originalInvoicesPagination.pageSize}
            pageSizeOptions={[5, 10, 20, 50]}
            itemLabel="hóa đơn điện tử GTGT"
            compact
            scrollTargetRef={originalInvoicesBoxRef}
            ariaLabel="Phân trang hóa đơn điện tử GTGT"
            onPageChange={originalInvoicesPagination.setPage}
            onPageSizeChange={originalInvoicesPagination.setPageSize}
          />
        </div>
      ) : (
        /* STATE 2: Paid (Online / POS / Collected COD) — Branded Sale Receipt Card(s) */
        <div
          ref={saleReceiptsBoxRef}
          className="mt-4 scroll-mt-28 space-y-3"
        >
          {saleReceiptsPagination.pageItems.map((rec) => renderSaleReceiptCard(rec))}
          <PaginationBar
            page={saleReceiptsPagination.page}
            totalPages={saleReceiptsPagination.totalPages}
            totalItems={saleReceiptsPagination.totalItems}
            pageSize={saleReceiptsPagination.pageSize}
            pageSizeOptions={[5, 10, 20, 50]}
            itemLabel="biên lai"
            compact
            scrollTargetRef={saleReceiptsBoxRef}
            ariaLabel="Phân trang danh sách biên lai"
            onPageChange={saleReceiptsPagination.setPage}
            onPageSizeChange={saleReceiptsPagination.setPageSize}
          />
        </div>
      )}

      {/* When VAT E-Invoice already exists even while saleReceipts === 0 (edge case) */}
      {receipts.length === 0 && originalInvoices.length > 0 ? (
        <div
          ref={originalInvoicesBoxRef}
          data-testid="original-einvoice-list"
          className="mt-4 space-y-3"
        >
          {originalInvoicesPagination.pageItems.map((inv) =>
            renderOriginalEinvoiceCard(inv),
          )}
          <PaginationBar
            page={originalInvoicesPagination.page}
            totalPages={originalInvoicesPagination.totalPages}
            totalItems={originalInvoicesPagination.totalItems}
            pageSize={originalInvoicesPagination.pageSize}
            pageSizeOptions={[5, 10, 20, 50]}
            itemLabel="hóa đơn điện tử GTGT"
            compact
            scrollTargetRef={originalInvoicesBoxRef}
            ariaLabel="Phân trang hóa đơn điện tử GTGT"
            onPageChange={originalInvoicesPagination.setPage}
            onPageSizeChange={originalInvoicesPagination.setPageSize}
          />
        </div>
      ) : null}

      {/* STATE 4: Refund / RMA Vouchers (Preserves Original BL-... Above & Shows Refund BL-... Below) */}
      {refundReceipts.length > 0 ? (
        <div
          ref={refundReceiptsBoxRef}
          data-testid="refund-receipt-list"
          className="mt-4 scroll-mt-28 space-y-3"
        >
          <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
            Biên lai Hoàn tiền &amp; Điều chỉnh giao dịch ({refundReceipts.length})
          </p>
          {refundReceiptsPagination.pageItems.map((rec) => {
            const parentNo =
              (rec as PaymentReceiptDTO & { parentReceiptNumber?: string | null })
                .parentReceiptNumber ??
              primarySaleReceipt?.receiptNumber ??
              null;
            return (
              <article
                key={rec.id}
                data-testid="refund-receipt-card"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-[#FFFFFF] p-4 text-xs shadow-xs"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="whitespace-nowrap rounded-lg border border-amber-400/75 bg-amber-50 px-2.5 py-0.5 text-[10px] font-semibold text-amber-950">
                      Biên lai Hoàn tiền ({rec.receiptNumber})
                    </span>
                    <span className="whitespace-nowrap font-mono text-xs font-bold tabular-nums text-[#111111]">
                      {FORMAT_VND(Math.abs(rec.amountVnd))}
                    </span>
                  </div>
                  <p className="text-[11px] text-[#666660]">
                    Phát hành{' '}
                    <span className="whitespace-nowrap tabular-nums">
                      {new Date(rec.paidAt || rec.createdAt).toLocaleString('vi-VN')}
                    </span>
                    {parentNo ? (
                      <>
                        {' · '}Tham chiếu biên lai gốc:{' '}
                        <code className="whitespace-nowrap font-mono font-semibold text-[#111111]">
                          {parentNo}
                        </code>
                      </>
                    ) : null}
                  </p>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="preview-refund-receipt-btn"
                    onClick={() => setPreviewReceiptDto(rec)}
                    className="whitespace-nowrap rounded-lg bg-[#111111] px-3.5 py-1.5 text-[11px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#27272A]"
                  >
                    Xem biên lai bản mềm
                  </button>
                  <button
                    type="button"
                    disabled={downloadingKey === `rec-${rec.id}`}
                    onClick={() =>
                      void handleDownload(
                        `rec-${rec.id}`,
                        urls.receiptPdf(rec),
                        `Bien-lai-TryVibe-${rec.receiptNumber}.pdf`,
                        urls.receiptPdfFallback(rec),
                      )
                    }
                    className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-1.5 text-[11px] font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5] disabled:opacity-50"
                  >
                    {downloadingKey === `rec-${rec.id}` ? 'Đang tải...' : 'Tải PDF'}
                  </button>
                </div>
              </article>
            );
          })}
          <PaginationBar
            page={refundReceiptsPagination.page}
            totalPages={refundReceiptsPagination.totalPages}
            totalItems={refundReceiptsPagination.totalItems}
            pageSize={refundReceiptsPagination.pageSize}
            pageSizeOptions={[5, 10, 20, 50]}
            itemLabel="biên lai hoàn tiền"
            compact
            scrollTargetRef={refundReceiptsBoxRef}
            ariaLabel="Phân trang biên lai hoàn tiền"
            onPageChange={refundReceiptsPagination.setPage}
            onPageSizeChange={refundReceiptsPagination.setPageSize}
          />
        </div>
      ) : null}

      {/* Adjustment / Replacement E-Invoices (RMA Refunds & Corrections) */}
      {adjustmentOrReplacementInvoices.length > 0 ? (
        <div
          ref={adjustmentsBoxRef}
          data-testid="adjustment-einvoice-list"
          className="mt-4 scroll-mt-28 space-y-3"
        >
          <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
            Hóa đơn Điều chỉnh / Thay thế liên kết ({adjustmentOrReplacementInvoices.length})
          </p>
          {adjustmentsPagination.pageItems.map((inv) => {
            const kindMeta = EINVOICE_KIND_LABELS_VI[inv.invoiceKind] ?? {
              label: inv.invoiceKind,
              badgeClass: 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]',
            };
            const statusMeta = EINVOICE_STATUS_LABELS_VI[inv.status] ?? {
              label: inv.status,
              badgeClass: 'border-[#E5E5E3] bg-[#FFFFFF] text-[#666660]',
            };
            return (
              <article
                key={inv.id}
                data-testid="adjustment-einvoice-card"
                className="rounded-xl border border-amber-300 bg-[#FFFFFF] p-4 text-xs shadow-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`whitespace-nowrap rounded-lg border px-2.5 py-0.5 text-[10px] font-semibold ${kindMeta.badgeClass}`}
                      >
                        {kindMeta.label}
                      </span>
                      <span
                        className={`whitespace-nowrap rounded-lg border px-2.5 py-0.5 text-[10px] font-medium ${statusMeta.badgeClass}`}
                      >
                        {statusMeta.label}
                      </span>
                    </div>
                    <h4 className="mt-1.5 text-base font-semibold text-[#111111]">
                      Ký hiệu <span className="font-mono whitespace-nowrap">{inv.symbol}</span> · Số{' '}
                      <span className="font-mono whitespace-nowrap tabular-nums">
                        {inv.invoiceNumber ?? '—'}
                      </span>
                    </h4>
                    {inv.parentSymbol || inv.parentInvoiceNumber ? (
                      <p className="mt-0.5 text-[11px] text-[#666660]">
                        Tham chiếu HĐĐT gốc:{' '}
                        <code className="whitespace-nowrap font-mono font-semibold text-[#111111]">
                          {inv.parentSymbol ?? inv.symbol}-{inv.parentInvoiceNumber ?? '—'}
                        </code>
                        {inv.adjustmentReason ? ` · Lý do: ${inv.adjustmentReason}` : ''}
                      </p>
                    ) : inv.adjustmentReason ? (
                      <p className="mt-0.5 text-[11px] text-[#666660]">
                        Lý do: {inv.adjustmentReason}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-2">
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
                      className="whitespace-nowrap rounded-lg bg-[#111111] px-3.5 py-1.5 text-[11px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#27272A] disabled:opacity-50"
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
                      className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-1.5 text-[11px] font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5] disabled:opacity-50"
                    >
                      {downloadingKey === `einv-xml-${inv.id}` ? 'Đang tải...' : 'Tải XML'}
                    </button>
                  </div>
                </div>

                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[#E5E5E3] pt-2.5 text-[11px]">
                  <span className="text-[#666660]">
                    Mã CQT:{' '}
                    <code className="font-mono font-semibold text-[#111111]">
                      {inv.cqtCode || 'Đang cấp mã'}
                    </code>
                    {inv.lookupCode ? (
                      <>
                        {' · '}Mã tra cứu:{' '}
                        <code className="font-mono font-semibold text-[#111111]">
                          {inv.lookupCode}
                        </code>
                      </>
                    ) : null}
                  </span>
                  <span className="whitespace-nowrap font-mono text-sm font-semibold tabular-nums text-[#111111]">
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
            pageSizeOptions={[5, 10, 20, 50]}
            itemLabel="hóa đơn điều chỉnh"
            compact
            scrollTargetRef={adjustmentsBoxRef}
            ariaLabel="Phân trang hóa đơn điều chỉnh"
            onPageChange={adjustmentsPagination.setPage}
            onPageSizeChange={adjustmentsPagination.setPageSize}
          />
        </div>
      ) : null}

      {/* Post-Order Additional VAT Invoice Request Form (within 24h deadline & not yet requested) */}
      {canShowAdditionalVatRequest ? (
        <div
          ref={vatFormContainerRef}
          data-testid="additional-vat-request-box"
          className="mt-4 rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-4 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-semibold text-[#111111]">
                Yêu cầu xuất Hóa đơn VAT (GTGT) trong 24h
              </p>
              {deadlineMs && nowMs !== null ? (
                <p
                  data-testid="vat-deadline-countdown"
                  className="mt-0.5 text-[11px] tabular-nums text-[#666660]"
                >
                  Còn <strong className="text-[#111111]">{formatRemainingCountdownVi(deadlineMs, nowMs)}</strong> để gửi yêu
                  cầu xuất hóa đơn (hạn chót{' '}
                  <span className="whitespace-nowrap">
                    {new Date(deadlineMs).toLocaleString('vi-VN')}
                  </span>
                  ).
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
              className="whitespace-nowrap rounded-lg bg-[#111111] px-4 py-2 text-[11px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#27272A]"
            >
              {vatFormOpen ? 'Thu gọn biểu mẫu' : 'Yêu cầu xuất Hóa đơn VAT'}
            </button>
          </div>

          {vatFormOpen ? (
            <form
              onSubmit={handleSubmitVatRequest}
              data-testid="additional-vat-request-form"
              className="mt-4 space-y-3.5 border-t border-[#E5E5E3] pt-4"
            >
              <div className="inline-flex rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] p-1 text-xs">
                <button
                  type="button"
                  onClick={() => setVatBuyerType(BuyerVatType.CORPORATE)}
                  className={`rounded-md px-3.5 py-1.5 font-semibold transition-colors ${
                    vatBuyerType === BuyerVatType.CORPORATE
                      ? 'bg-[#111111] text-[#FFFFFF]'
                      : 'text-[#666660] hover:text-[#111111]'
                  }`}
                >
                  Doanh nghiệp / Tổ chức
                </button>
                <button
                  type="button"
                  onClick={() => setVatBuyerType(BuyerVatType.PERSONAL)}
                  className={`rounded-md px-3.5 py-1.5 font-semibold transition-colors ${
                    vatBuyerType === BuyerVatType.PERSONAL
                      ? 'bg-[#111111] text-[#FFFFFF]'
                      : 'text-[#666660] hover:text-[#111111]'
                  }`}
                >
                  Cá nhân
                </button>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-xs">
                  <span className="text-[#666660]">
                    Mã số thuế (MST 10 hoặc 13 chữ số){' '}
                    {vatBuyerType === BuyerVatType.CORPORATE ? '*' : '(tùy chọn)'}
                  </span>
                  <input
                    type="text"
                    value={vatTaxCode}
                    onChange={(e) => setVatTaxCode(e.target.value)}
                    placeholder="0109998888 hoặc 0109998888-001"
                    data-testid="additional-vat-mst-input"
                    className={`mt-1 w-full rounded-lg border bg-[#F6F6F5] px-3 py-2 font-mono text-sm text-[#111111] outline-none focus:bg-[#FFFFFF] ${
                      liveMstValidation
                        ? liveMstValidation.valid
                          ? 'border-[#15803D]'
                          : 'border-[#C81E1E]'
                        : 'border-[#E5E5E3] focus:border-[#111111]'
                    }`}
                  />
                  {liveMstValidation ? (
                    <span
                      className={`mt-1 block text-[11px] ${
                        liveMstValidation.valid
                          ? 'font-medium text-[#15803D]'
                          : 'text-[#C81E1E]'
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
                    <span className="text-[#666660]">Tên công ty / Đơn vị *</span>
                    <input
                      type="text"
                      value={vatCompanyName}
                      onChange={(e) => setVatCompanyName(e.target.value)}
                      placeholder="Công ty TNHH Thời Trang Việt Nam"
                      data-testid="additional-vat-company-input"
                      className="mt-1 w-full rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-2 text-sm text-[#111111] outline-none focus:border-[#111111] focus:bg-[#FFFFFF]"
                    />
                  </label>
                ) : (
                  <label className="text-xs">
                    <span className="text-[#666660]">Họ tên người mua *</span>
                    <input
                      type="text"
                      value={vatFullName}
                      onChange={(e) => setVatFullName(e.target.value)}
                      placeholder="Nguyễn Minh Anh"
                      className="mt-1 w-full rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-2 text-sm text-[#111111] outline-none focus:border-[#111111] focus:bg-[#FFFFFF]"
                    />
                  </label>
                )}

                {vatBuyerType === BuyerVatType.CORPORATE ? (
                  <label className="text-xs">
                    <span className="text-[#666660]">Họ tên người mua hàng</span>
                    <input
                      type="text"
                      value={vatFullName}
                      onChange={(e) => setVatFullName(e.target.value)}
                      placeholder="Nguyễn Minh Anh"
                      className="mt-1 w-full rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-2 text-sm text-[#111111] outline-none focus:border-[#111111] focus:bg-[#FFFFFF]"
                    />
                  </label>
                ) : null}

                <label className="text-xs">
                  <span className="text-[#666660]">Email nhận hóa đơn PDF &amp; XML</span>
                  <input
                    type="email"
                    value={vatInvoiceEmail}
                    onChange={(e) => setVatInvoiceEmail(e.target.value)}
                    placeholder="ketoan@congty.vn"
                    data-testid="additional-vat-email-input"
                    className="mt-1 w-full rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-2 text-sm text-[#111111] outline-none focus:border-[#111111] focus:bg-[#FFFFFF]"
                  />
                </label>

                <label className="text-xs sm:col-span-2">
                  <span className="text-[#666660]">Địa chỉ ghi trên hóa đơn VAT</span>
                  <input
                    type="text"
                    value={vatTaxAddress}
                    onChange={(e) => setVatTaxAddress(e.target.value)}
                    placeholder="18 Hàng Trống, Hoàn Kiếm, Hà Nội"
                    data-testid="additional-vat-address-input"
                    className="mt-1 w-full rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-2 text-sm text-[#111111] outline-none focus:border-[#111111] focus:bg-[#FFFFFF]"
                  />
                </label>
              </div>

              {vatError ? (
                <p
                  role="alert"
                  data-testid="additional-vat-error"
                  className="rounded-lg border border-[#C81E1E]/30 bg-[#FEF2F2] px-3 py-2 text-xs text-[#C81E1E]"
                >
                  {vatError}
                </p>
              ) : null}

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setVatFormOpen(false)}
                  className="rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-2 text-xs font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={submittingVat}
                  data-testid="additional-vat-submit-btn"
                  className="rounded-lg bg-[#111111] px-5 py-2 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#27272A] disabled:opacity-50"
                >
                  {submittingVat ? 'Đang phát hành HĐĐT...' : 'Gửi yêu cầu xuất HĐĐT'}
                </button>
              </div>
            </form>
          ) : null}
        </div>
      ) : localVatRequested && originalInvoices.length === 0 ? (
        <div className="mt-4 rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-3 text-xs text-[#666660]">
          <strong className="text-[#111111]">Đã ghi nhận yêu cầu xuất Hóa đơn VAT</strong>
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

      {/* Branded TryVibe Soft Receipt Preview & Print Modal */}
      <TryVibeReceiptPreviewModal
        open={Boolean(previewReceiptDto && previewViewModel)}
        receipt={previewViewModel}
        downloadingPdf={
          Boolean(previewReceiptDto) &&
          downloadingKey === `modal-rec-${previewReceiptDto?.id}`
        }
        onDownloadPdf={
          previewReceiptDto
            ? () =>
                void handleDownload(
                  `modal-rec-${previewReceiptDto.id}`,
                  urls.receiptPdf(previewReceiptDto),
                  `Bien-lai-TryVibe-${previewReceiptDto.receiptNumber}.pdf`,
                  urls.receiptPdfFallback(previewReceiptDto),
                )
            : undefined
        }
        onClose={() => setPreviewReceiptDto(null)}
      />
    </section>
  );
}
