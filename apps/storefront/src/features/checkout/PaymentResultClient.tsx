'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SePayOrderStatusDTO } from '@atelier/contracts';
import { apiFetch } from '@/lib/api-client';
import { FORMAT_VND } from '@/lib/catalog-data';
import { refreshCartCount } from '@/lib/storefront-actions';

const PENDING_PAYMENT_STORAGE_KEY = 'atelier_pending_payment_v1';

const DEFAULT_SEPAY_BANK_FALLBACK = {
  bankBin: '970422',
  bankCode: 'MB',
  bankName: 'MB Bank',
  accountNo: '0000000000',
  accountName: 'TRYVIBE ATELIER',
} as const;

interface PendingPaymentBankInfo {
  bankBin?: string;
  bankCode?: string;
  bankName?: string;
  accountNo?: string;
  accountName?: string;
}

interface PendingPaymentContext {
  orderId?: string;
  orderCode?: string;
  provider?: string;
  amountVnd?: number;
  sepayQrImageUrl?: string | null;
  qrDataUrl?: string | null;
  vietQrPayload?: string | null;
  transferContent?: string | null;
  providerMode?: string | null;
  expiresAt?: string | null;
  bankInfo?: PendingPaymentBankInfo | null;
  createdAt?: string;
}

interface PaymentReturnVerificationResult {
  verified: boolean;
  paid: boolean;
  status: string;
  orderCode: string | null;
  provider: string | null;
  amountVnd: number | null;
  message: string;
  responseCode: string | null;
  transactionId?: string | null;
  orderStatus?: string | null;
}

interface RichSePayOrderStatusResponse extends SePayOrderStatusDTO {
  bankCode?: string | null;
  bankName?: string | null;
  bankBin?: string | null;
  accountNo?: string | null;
  accountName?: string | null;
  bankInfo?: PendingPaymentBankInfo | null;
  transferContent?: string | null;
  sepayQrImageUrl?: string | null;
  qrDataUrl?: string | null;
}

function readPendingPaymentContext(): PendingPaymentContext | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    const raw = window.sessionStorage.getItem(PENDING_PAYMENT_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as PendingPaymentContext;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function clearPendingPaymentContext(): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.sessionStorage.removeItem(PENDING_PAYMENT_STORAGE_KEY);
  } catch {
    // Ignore storage access errors
  }
}

function formatProviderLabel(provider: string | null | undefined): string {
  switch ((provider || '').toUpperCase()) {
    case 'VNPAY':
      return 'VNPay (ATM / QR / Thẻ Quốc tế)';
    case 'MOMO':
      return 'Ví điện tử MoMo';
    case 'VIETQR':
    case 'SEPAY':
      return 'Chuyển khoản QR tự động · SePay MB Bank';
    case 'PAYOS':
      return 'VietQR · PayOS';
    default:
      return provider || 'Cổng thanh toán TryVibe';
  }
}

function isSePayProviderName(provider: string | null | undefined): boolean {
  const upper = (provider || '').toUpperCase();
  return upper === 'VIETQR' || upper === 'SEPAY';
}

function formatBankDisplay(bankInfo: PendingPaymentBankInfo | null | undefined): {
  bankDisplay: string;
  bankCode: string;
  bankBin: string;
  accountNo: string;
  accountName: string;
} {
  const rawName =
    bankInfo?.bankName?.trim() || DEFAULT_SEPAY_BANK_FALLBACK.bankName;
  const bankCode = (
    bankInfo?.bankCode?.trim() || DEFAULT_SEPAY_BANK_FALLBACK.bankCode
  ).toUpperCase();
  const bankBin =
    bankInfo?.bankBin?.trim() || DEFAULT_SEPAY_BANK_FALLBACK.bankBin;
  const accountNo =
    bankInfo?.accountNo?.trim() || DEFAULT_SEPAY_BANK_FALLBACK.accountNo;
  const accountName = (
    bankInfo?.accountName?.trim() || DEFAULT_SEPAY_BANK_FALLBACK.accountName
  ).toUpperCase();

  const parenMatch = /^([^(]+?)\s*\(([^)]+)\)\s*$/.exec(rawName);
  const shortName = parenMatch?.[1]?.trim() || rawName;
  const bankDisplay = `${shortName} (${bankCode} · ${bankBin})`;

  return { bankDisplay, bankCode, bankBin, accountNo, accountName };
}

function buildSePayQrUrl(params: {
  accountNo: string;
  bankCode: string;
  amountVnd: number;
  transferContent: string;
}): string {
  const qs = new URLSearchParams({
    acc: params.accountNo,
    bank: params.bankCode,
    amount: String(Math.max(0, Math.round(params.amountVnd))),
    des: params.transferContent,
    template: 'compact',
  });
  return `https://qr.sepay.vn/img?${qs.toString()}`;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand
  }
  if (typeof document === 'undefined') return false;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function PaymentResultClient() {
  const searchParams = useSearchParams();
  const queryString = searchParams.toString();

  const [pendingContext, setPendingContext] = useState<PendingPaymentContext | null>(null);
  const [loading, setLoading] = useState(true);
  const [result, setResult] = useState<PaymentReturnVerificationResult | null>(null);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [checkingSePay, setCheckingSePay] = useState(false);
  const [sepayCheckNotice, setSepayCheckNotice] = useState<string | null>(null);
  const [liveSePayMeta, setLiveSePayMeta] = useState<RichSePayOrderStatusResponse | null>(
    null,
  );
  const [failedQrUrls, setFailedQrUrls] = useState<string[]>([]);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [copiedToast, setCopiedToast] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const handleCopy = useCallback(async (fieldKey: string, value: string, label: string) => {
    const ok = await copyTextWithFallback(value);
    if (!ok) return;
    setCopiedField(fieldKey);
    setCopiedToast(`Đã sao chép ${label}`);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedField(null);
      setCopiedToast(null);
      copyTimerRef.current = null;
    }, 2200);
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const verifyReturn = useCallback(async () => {
    setLoading(true);
    setNetworkError(null);
    setSepayCheckNotice(null);

    const saved = readPendingPaymentContext();
    setPendingContext(saved);

    let effectiveQs = queryString;
    if (!effectiveQs && saved?.orderCode) {
      const fallback = new URLSearchParams({
        orderCode: saved.orderCode,
        ...(saved.provider ? { provider: saved.provider } : {}),
      });
      effectiveQs = fallback.toString();
    }

    if (!effectiveQs) {
      setResult({
        verified: false,
        paid: false,
        status: 'INVALID_REQUEST',
        orderCode: null,
        provider: null,
        amountVnd: null,
        message:
          'Không tìm thấy tham số xác thực thanh toán từ cổng giao dịch. Vui lòng kiểm tra lại đơn hàng của bạn.',
        responseCode: 'MISSING_PARAMS',
      });
      setLoading(false);
      return;
    }

    const res = await apiFetch<PaymentReturnVerificationResult>(
      `/bff/v1/storefront/payments/return?${effectiveQs}`,
      { skipAuthRefresh: true, timeoutMs: 15_000 },
    );

    setLoading(false);

    if (!res.ok || !res.data) {
      setNetworkError(
        res.error?.message ||
          'Không thể kết nối máy chủ đối soát thanh toán lúc này. Vui lòng thử kiểm tra lại sau giây lát.',
      );
      return;
    }

    setResult(res.data);
    if (res.data.verified && res.data.paid) {
      clearPendingPaymentContext();
      refreshCartCount();
    }
  }, [queryString]);

  useEffect(() => {
    void verifyReturn();
  }, [verifyReturn]);

  const resolvedOrderCode =
    result?.orderCode ??
    searchParams.get('vnp_TxnRef') ??
    searchParams.get('orderId') ??
    searchParams.get('orderCode') ??
    pendingContext?.orderCode ??
    null;

  const resolvedAmountVnd = useMemo(() => {
    if (typeof result?.amountVnd === 'number' && result.amountVnd >= 0) {
      return result.amountVnd;
    }
    if (typeof pendingContext?.amountVnd === 'number' && pendingContext.amountVnd >= 0) {
      return pendingContext.amountVnd;
    }
    return null;
  }, [pendingContext?.amountVnd, result?.amountVnd]);

  const resolvedProvider =
    result?.provider ?? searchParams.get('provider') ?? pendingContext?.provider ?? null;
  const isSePayFlow = isSePayProviderName(resolvedProvider);

  const visualState: 'LOADING' | 'SUCCESS' | 'PENDING' | 'FAILED' = useMemo(() => {
    if (loading) return 'LOADING';
    if (networkError || !result) return 'FAILED';
    if (result.verified && result.paid) return 'SUCCESS';
    if (result.verified && result.status.toUpperCase() === 'PENDING') return 'PENDING';
    return 'FAILED';
  }, [loading, networkError, result]);

  const checkSePayStatusNow = useCallback(
    async (silent = false) => {
      if (!resolvedOrderCode) return;
      if (!silent) {
        setCheckingSePay(true);
        setSepayCheckNotice(null);
      }
      const res = await apiFetch<RichSePayOrderStatusResponse>(
        `/bff/v1/payments/sepay/status/${encodeURIComponent(resolvedOrderCode)}`,
        { timeoutMs: 12_000 },
      );
      if (!silent) {
        setCheckingSePay(false);
      }

      if (!res.ok || !res.data) {
        if (!silent) {
          setSepayCheckNotice(
            res.error?.message ||
              'Chưa thể kết nối kiểm tra giao dịch SePay lúc này. Vui lòng thử lại sau vài giây.',
          );
        }
        return;
      }

      setLiveSePayMeta(res.data);

      if (res.data.paid) {
        clearPendingPaymentContext();
        refreshCartCount();
        setResult({
          verified: true,
          paid: true,
          status: res.data.status || 'SUCCEEDED',
          orderCode: res.data.orderCode,
          provider: 'SEPAY',
          amountVnd: res.data.amountVnd,
          message:
            res.data.message ||
            `SePay MB Bank đã xác nhận thanh toán thành công cho đơn #${res.data.orderCode}!`,
          responseCode: '00',
          transactionId: res.data.providerTxId,
          orderStatus: res.data.orderStatus ?? 'CONFIRMED',
        });
        setSepayCheckNotice(null);
      } else if (!silent) {
        setSepayCheckNotice(
          res.data.message ||
            'Chưa ghi nhận chuyển khoản khớp mã đơn trên SePay. Nếu bạn vừa chuyển, vui lòng đợi 5–15 giây để MB Bank báo về rồi nhấn kiểm tra lại.',
        );
      }
    },
    [resolvedOrderCode],
  );

  // Automatic live SePay polling while pending on result page
  useEffect(() => {
    if (visualState !== 'PENDING' || !isSePayFlow || !resolvedOrderCode) {
      return undefined;
    }
    void checkSePayStatusNow(true);
    const timer = window.setInterval(() => {
      void checkSePayStatusNow(true);
    }, 3500);
    return () => {
      window.clearInterval(timer);
    };
  }, [checkSePayStatusNow, isSePayFlow, resolvedOrderCode, visualState]);

  const sepayBank = useMemo(() => {
    const mergedBank: PendingPaymentBankInfo = {
      bankBin:
        liveSePayMeta?.bankInfo?.bankBin ??
        liveSePayMeta?.bankBin ??
        pendingContext?.bankInfo?.bankBin ??
        undefined,
      bankCode:
        liveSePayMeta?.bankInfo?.bankCode ??
        liveSePayMeta?.bankCode ??
        pendingContext?.bankInfo?.bankCode ??
        undefined,
      bankName:
        liveSePayMeta?.bankInfo?.bankName ??
        liveSePayMeta?.bankName ??
        pendingContext?.bankInfo?.bankName ??
        undefined,
      accountNo:
        liveSePayMeta?.bankInfo?.accountNo ??
        liveSePayMeta?.accountNo ??
        pendingContext?.bankInfo?.accountNo ??
        undefined,
      accountName:
        liveSePayMeta?.bankInfo?.accountName ??
        liveSePayMeta?.accountName ??
        pendingContext?.bankInfo?.accountName ??
        undefined,
    };
    return formatBankDisplay(mergedBank);
  }, [liveSePayMeta, pendingContext?.bankInfo]);

  const sepayTransferContent = useMemo(() => {
    if (liveSePayMeta?.transferContent?.trim()) {
      return liveSePayMeta.transferContent.trim();
    }
    if (pendingContext?.transferContent?.trim()) {
      return pendingContext.transferContent.trim();
    }
    if (resolvedOrderCode) {
      return `TRYVIBE ${resolvedOrderCode.replace(/[^A-Za-z0-9]/g, '').toUpperCase()}`;
    }
    return 'TRYVIBE';
  }, [liveSePayMeta?.transferContent, pendingContext?.transferContent, resolvedOrderCode]);

  useEffect(() => {
    setFailedQrUrls([]);
  }, [resolvedOrderCode]);

  const sepayQrCandidates = useMemo(() => {
    const list: string[] = [];
    const push = (url: string | null | undefined) => {
      const clean = url?.trim();
      if (clean && !list.includes(clean)) {
        list.push(clean);
      }
    };
    push(liveSePayMeta?.sepayQrImageUrl);
    if (pendingContext?.sepayQrImageUrl) {
      push(pendingContext.sepayQrImageUrl);
    } else if (resolvedAmountVnd !== null && resolvedAmountVnd > 0) {
      push(
        buildSePayQrUrl({
          accountNo: sepayBank.accountNo,
          bankCode: sepayBank.bankCode,
          amountVnd: resolvedAmountVnd,
          transferContent: sepayTransferContent,
        }),
      );
    }
    push(liveSePayMeta?.qrDataUrl);
    push(pendingContext?.qrDataUrl);
    return list;
  }, [
    liveSePayMeta?.qrDataUrl,
    liveSePayMeta?.sepayQrImageUrl,
    pendingContext?.qrDataUrl,
    pendingContext?.sepayQrImageUrl,
    resolvedAmountVnd,
    sepayBank.accountNo,
    sepayBank.bankCode,
    sepayTransferContent,
  ]);

  const activeQrUrl = useMemo(
    () => sepayQrCandidates.find((url) => !failedQrUrls.includes(url)) ?? null,
    [failedQrUrls, sepayQrCandidates],
  );

  return (
    <div className="mx-auto max-w-3xl px-4 py-12 sm:px-6 lg:px-10 lg:py-16">
      <div className="rounded-[28px] border border-[#B08A4A]/35 bg-[#FBF7EF] p-7 shadow-xl sm:p-10">
        {visualState === 'LOADING' ? (
          <div className="py-12 text-center">
            <div className="mx-auto h-12 w-12 animate-spin rounded-full border-2 border-[#B08A4A]/30 border-t-[#8A672C]" />
            <p className="eyebrow mt-6 text-[#8A672C]">
              {isSePayFlow
                ? 'Đang đối soát giao dịch SePay · MB Bank'
                : 'Đang xác thực chữ ký HMAC'}
            </p>
            <h1 className="mt-2 font-editorial text-3xl font-light text-[#1C1410] sm:text-4xl">
              Đang đối soát kết quả thanh toán
            </h1>
            <p className="mt-3 text-sm text-[#6B5B4C]">
              Hệ thống TryVibe đang xác minh giao dịch và đồng bộ trạng thái đơn hàng của bạn…
            </p>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#B08A4A]/25 pb-6">
              <div>
                <p className="eyebrow text-[#8A672C]">
                  {visualState === 'SUCCESS'
                    ? isSePayFlow
                      ? 'SePay MB Bank đã xác nhận thanh toán tự động'
                      : 'Xác thực chữ ký số thành công'
                    : visualState === 'PENDING'
                      ? isSePayFlow
                        ? 'Đang chờ xác nhận chuyển khoản SePay MB Bank'
                        : 'Đang chờ xác nhận từ ngân hàng'
                      : 'Cảnh báo đối soát thanh toán'}
                </p>
                <h1 className="mt-2 font-editorial text-3xl font-light text-[#1C1410] sm:text-4xl">
                  {visualState === 'SUCCESS'
                    ? 'Thanh toán thành công'
                    : visualState === 'PENDING'
                      ? 'Đang chờ đối soát giao dịch'
                      : result?.verified && result.status.toUpperCase() === 'CANCELLED'
                        ? 'Giao dịch đã được hủy'
                        : 'Thanh toán thất bại hoặc chữ ký không hợp lệ'}
                </h1>
              </div>

              <span
                data-testid="payment-result-status-badge"
                className={`inline-flex shrink-0 whitespace-nowrap items-center rounded-full border px-4 py-1.5 text-xs font-medium tracking-[0.14em] uppercase ${
                  visualState === 'SUCCESS'
                    ? 'border-emerald-700/30 bg-emerald-50 text-emerald-900'
                    : visualState === 'PENDING'
                      ? 'border-[#B08A4A]/50 bg-[#F4EBDA] text-[#5C431C]'
                      : 'border-red-700/30 bg-red-50 text-red-900'
                }`}
              >
                {visualState === 'SUCCESS'
                  ? 'Đã thanh toán'
                  : visualState === 'PENDING'
                    ? 'Chờ đối soát'
                    : result?.status === 'SIGNATURE_INVALID'
                      ? 'Chữ ký không hợp lệ'
                      : 'Chưa hoàn tất'}
              </span>
            </div>

            <div
              role="status"
              className={`mt-6 rounded-2xl border p-4 text-sm leading-relaxed ${
                visualState === 'SUCCESS'
                  ? 'border-emerald-300/70 bg-emerald-50/70 text-emerald-950'
                  : visualState === 'PENDING'
                    ? 'border-[#B08A4A]/40 bg-[#F4EBDA]/75 text-[#3B2E25]'
                    : 'border-red-300/80 bg-red-50/80 text-red-950'
              }`}
            >
              {networkError ||
                result?.message ||
                'Không thể xác thực trạng thái thanh toán lúc này.'}
            </div>

            <dl className="mt-6 grid gap-3 rounded-2xl border border-[#B08A4A]/25 bg-white/90 p-5 text-sm sm:grid-cols-2">
              <div className="space-y-1">
                <dt className="text-[11px] uppercase tracking-[0.18em] text-[#7A6A5B]">
                  Mã đơn hàng
                </dt>
                <dd
                  data-testid="payment-result-order-code"
                  className="whitespace-nowrap font-mono text-base font-semibold tabular-nums text-[#1C1410]"
                >
                  {resolvedOrderCode ? `#${resolvedOrderCode}` : 'Chưa xác định'}
                </dd>
              </div>

              <div className="space-y-1">
                <dt className="text-[11px] uppercase tracking-[0.18em] text-[#7A6A5B]">
                  Số tiền giao dịch
                </dt>
                <dd className="whitespace-nowrap font-editorial text-2xl font-medium tabular-nums text-[#1C1410]">
                  {resolvedAmountVnd !== null ? FORMAT_VND(resolvedAmountVnd) : '—'}
                </dd>
              </div>

              <div className="space-y-1">
                <dt className="text-[11px] uppercase tracking-[0.18em] text-[#7A6A5B]">
                  Cổng thanh toán
                </dt>
                <dd className="text-[#2B2019]">{formatProviderLabel(resolvedProvider)}</dd>
              </div>

              <div className="space-y-1">
                <dt className="text-[11px] uppercase tracking-[0.18em] text-[#7A6A5B]">
                  Trạng thái xác thực
                </dt>
                <dd className="font-mono text-xs text-[#5A4A3E]">
                  {result
                    ? `${result.verified ? 'VERIFIED' : 'UNVERIFIED'} · ${result.status}${result.responseCode ? ` (${result.responseCode})` : ''}`
                    : 'ERROR'}
                </dd>
              </div>
            </dl>

            {/* Pending SePay MB Bank QR & Transfer Details Card */}
            {visualState === 'PENDING' && isSePayFlow && resolvedOrderCode ? (
              <div
                data-testid="payment-result-sepay-card"
                className="mt-6 rounded-2xl border border-[#B08A4A]/35 bg-white p-5 shadow-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#B08A4A]/20 pb-3">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[#8A672C]">
                    Quét mã QR hoặc chuyển khoản SePay · MB Bank
                  </p>
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-0.5 text-[10px] font-medium text-emerald-900">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-600" />
                    Đang tự động kiểm tra
                  </span>
                </div>

                {copiedToast ? (
                  <p
                    role="status"
                    className="mt-3 rounded-xl bg-[#1C1410] px-3.5 py-2 text-xs text-[#EBCF8F]"
                  >
                    ✓ {copiedToast}
                  </p>
                ) : null}

                <div className="mt-4 grid items-start gap-5 sm:grid-cols-[190px_1fr]">
                  <div className="mx-auto w-full max-w-[190px] rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-3 text-center">
                    {activeQrUrl ? (
                      <img
                        src={activeQrUrl}
                        alt={`Mã QR SePay MB Bank đơn ${resolvedOrderCode}`}
                        onError={() =>
                          setFailedQrUrls((prev) =>
                            prev.includes(activeQrUrl)
                              ? prev
                              : [...prev, activeQrUrl],
                          )
                        }
                        className="aspect-square w-full rounded-xl bg-white object-contain"
                      />
                    ) : (
                      <div className="flex aspect-square w-full flex-col items-center justify-center rounded-xl border border-dashed border-[#B08A4A]/45 bg-white p-3 text-center">
                        <span className="font-editorial text-lg text-[#8A672C]">
                          SePay MB Bank
                        </span>
                        <span className="mt-1 font-mono text-xs font-semibold text-[#1C1410]">
                          {sepayBank.accountNo}
                        </span>
                      </div>
                    )}
                    <p className="mt-2 text-[10.5px] text-[#7A6A5B]">
                      Quét bằng app ngân hàng để điền sẵn số tiền &amp; nội dung.
                    </p>
                  </div>

                  <div className="space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-2 border-b border-[#B08A4A]/15 pb-2">
                      <div>
                        <span className="block text-[10.5px] text-[#7A6A5B]">Ngân hàng</span>
                        <strong className="text-[#1C1410]">{sepayBank.bankDisplay}</strong>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 border-b border-[#B08A4A]/15 pb-2">
                      <div>
                        <span className="block text-[10.5px] text-[#7A6A5B]">Số tài khoản</span>
                        <strong className="font-mono text-sm tabular-nums text-[#1C1410]">
                          {sepayBank.accountNo}
                        </strong>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopy(
                            'accountNo',
                            sepayBank.accountNo,
                            `Số tài khoản (${sepayBank.accountNo})`,
                          )
                        }
                        className="shrink-0 whitespace-nowrap rounded-lg border border-[#B08A4A]/35 bg-[#FBF7EF] px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-[#5C431C]"
                      >
                        {copiedField === 'accountNo' ? '✓ Đã chép' : 'Sao chép'}
                      </button>
                    </div>

                    <div className="flex items-center justify-between gap-2 border-b border-[#B08A4A]/15 pb-2">
                      <div>
                        <span className="block text-[10.5px] text-[#7A6A5B]">Chủ tài khoản</span>
                        <strong className="uppercase text-[#1C1410]">
                          {sepayBank.accountName}
                        </strong>
                      </div>
                    </div>

                    {resolvedAmountVnd !== null ? (
                      <div className="flex items-center justify-between gap-2 border-b border-[#B08A4A]/15 pb-2">
                        <div>
                          <span className="block text-[10.5px] text-[#7A6A5B]">Số tiền</span>
                          <strong className="whitespace-nowrap font-mono text-sm tabular-nums text-[#1C1410]">
                            {FORMAT_VND(resolvedAmountVnd)}
                          </strong>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy(
                              'amount',
                              String(Math.round(resolvedAmountVnd)),
                              `Số tiền (${FORMAT_VND(resolvedAmountVnd)})`,
                            )
                          }
                          className="shrink-0 whitespace-nowrap rounded-lg border border-[#B08A4A]/35 bg-[#FBF7EF] px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-[#5C431C]"
                        >
                          {copiedField === 'amount' ? '✓ Đã chép' : 'Sao chép'}
                        </button>
                      </div>
                    ) : null}

                    <div className="rounded-xl border border-[#B08A4A]/45 bg-[#F4EBDA]/80 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="block text-[10px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                            Nội dung chuyển khoản
                          </span>
                          <code className="mt-0.5 inline-block rounded bg-white px-2 py-0.5 font-mono text-xs font-semibold text-[#1C1410]">
                            {sepayTransferContent}
                          </code>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy(
                              'content',
                              sepayTransferContent,
                              `Nội dung (${sepayTransferContent})`,
                            )
                          }
                          className="shrink-0 whitespace-nowrap rounded-lg bg-[#1C1410] px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-[#EBCF8F]"
                        >
                          {copiedField === 'content' ? '✓ Đã chép' : 'Sao chép'}
                        </button>
                      </div>
                      <p className="mt-1.5 text-[11px] text-[#5C431C]">
                        Giữ nguyên nội dung chuyển khoản để SePay tự động xác nhận đơn trong 5–15
                        giây.
                      </p>
                    </div>
                  </div>
                </div>

                {sepayCheckNotice ? (
                  <p
                    role="status"
                    className="mt-3 rounded-xl border border-[#B08A4A]/40 bg-[#F4EBDA]/75 px-3.5 py-2 text-xs text-[#3B2E25]"
                  >
                    {sepayCheckNotice}
                  </p>
                ) : null}
              </div>
            ) : null}

            <div className="mt-8 flex flex-wrap items-center gap-3">
              {visualState === 'PENDING' && isSePayFlow && resolvedOrderCode ? (
                <button
                  type="button"
                  data-testid="payment-result-sepay-check-btn"
                  disabled={checkingSePay}
                  onClick={() => void checkSePayStatusNow(false)}
                  className="btn btn--gold !px-6 !py-3 !text-xs disabled:opacity-50"
                >
                  {checkingSePay
                    ? 'Đang kiểm tra giao dịch SePay...'
                    : 'Tôi đã chuyển khoản · Kiểm tra ngay'}
                </button>
              ) : null}

              {resolvedOrderCode ? (
                <Link
                  href={`/don-hang/${encodeURIComponent(resolvedOrderCode)}`}
                  className={
                    visualState === 'PENDING' && isSePayFlow
                      ? 'btn btn--line !px-6 !py-3 !text-xs'
                      : 'btn btn--gold !px-6 !py-3 !text-xs'
                  }
                >
                  Theo dõi đơn hàng #{resolvedOrderCode}
                </Link>
              ) : null}

              {(visualState === 'PENDING' && !isSePayFlow) || networkError ? (
                <button
                  type="button"
                  onClick={() => void verifyReturn()}
                  className="rounded-full border border-[#8A672C]/50 bg-[#F4EBDA] px-5 py-3 text-xs font-medium uppercase tracking-[0.14em] text-[#5C431C] transition-colors hover:bg-[#EBCF8F]"
                >
                  Kiểm tra lại trạng thái
                </button>
              ) : null}

              {visualState !== 'SUCCESS' ? (
                <Link
                  href="/thanh-toan"
                  className="btn btn--line !px-6 !py-3 !text-xs"
                >
                  Quay lại trang thanh toán
                </Link>
              ) : (
                <Link
                  href="/bo-suu-tap"
                  className="btn btn--line !px-6 !py-3 !text-xs"
                >
                  Khám phá Bộ sưu tập
                </Link>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
