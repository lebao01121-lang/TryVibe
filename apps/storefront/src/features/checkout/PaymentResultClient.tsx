'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SePayOrderStatusDTO } from '@atelier/contracts';
import { apiFetch } from '@/lib/api-client';
import { FORMAT_VND } from '@/lib/catalog-data';
import { refreshCartCount } from '@/lib/storefront-actions';
import {
  buildSePayQrUrl,
  clearPendingPaymentStorage as clearPendingPaymentContext,
  copyTextWithFallback,
  formatPaymentProviderLabel as formatProviderLabel,
  isSePayProviderName,
  readPendingPaymentStorage as readPendingPaymentContext,
  resolveSePayBankDetails,
  type PendingPaymentBankInfo,
  type PendingPaymentContext,
} from './sepay-payment-helpers';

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
    return resolveSePayBankDetails(mergedBank);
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
    <div className="mx-auto max-w-[840px] px-5 py-12">
      <div className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6 shadow-none sm:p-9">
        {visualState === 'LOADING' ? (
          <div className="py-12 text-center">
            <div className="mx-auto h-11 w-11 animate-spin rounded-full border-2 border-[#E5E5E3] border-t-[#111111]" />
            <p className="mt-6 text-[11px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
              {isSePayFlow
                ? 'Đang đối soát giao dịch SePay · MB Bank'
                : 'Đang xác thực chữ ký HMAC'}
            </p>
            <h1 className="mt-2 text-2xl font-semibold tracking-tight text-[#111111] sm:text-3xl">
              Đang đối soát kết quả thanh toán
            </h1>
            <p className="mt-3 text-sm text-[#666660]">
              Hệ thống TryVibe đang xác minh giao dịch và đồng bộ trạng thái đơn hàng của bạn…
            </p>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#E5E5E3] pb-6">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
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
                <h1 className="mt-1.5 text-2xl font-semibold tracking-tight text-[#111111] sm:text-3xl">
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
                className={`inline-flex shrink-0 whitespace-nowrap items-center rounded-none border px-3.5 py-1.5 text-xs font-semibold uppercase tracking-[0.1em] ${
                  visualState === 'SUCCESS'
                    ? 'border-[#15803D]/30 bg-[#15803D]/[0.08] text-[#15803D]'
                    : visualState === 'PENDING'
                      ? 'border-[#D4D4D0] bg-[#F6F6F5] text-[#111111]'
                      : 'border-[#C81E1E]/30 bg-[#C81E1E]/[0.06] text-[#C81E1E]'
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
              className={`mt-6 rounded-none border p-4 text-sm leading-relaxed ${
                visualState === 'SUCCESS'
                  ? 'border-[#15803D]/30 bg-[#15803D]/[0.06] text-[#111111]'
                  : visualState === 'PENDING'
                    ? 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]'
                    : 'border-[#C81E1E]/30 bg-[#C81E1E]/[0.06] text-[#C81E1E]'
              }`}
            >
              {networkError ||
                result?.message ||
                'Không thể xác thực trạng thái thanh toán lúc này.'}
            </div>

            <dl className="mt-6 grid gap-4 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-5 text-sm sm:grid-cols-2">
              <div className="space-y-1">
                <dt className="text-[11px] font-medium uppercase tracking-[0.14em] text-[#666660]">
                  Mã đơn hàng
                </dt>
                <dd
                  data-testid="payment-result-order-code"
                  className="whitespace-nowrap font-mono text-base font-semibold tabular-nums text-[#111111]"
                >
                  {resolvedOrderCode ? `#${resolvedOrderCode}` : 'Chưa xác định'}
                </dd>
              </div>

              <div className="space-y-1">
                <dt className="text-[11px] font-medium uppercase tracking-[0.14em] text-[#666660]">
                  Số tiền giao dịch
                </dt>
                <dd className="whitespace-nowrap text-xl font-semibold tabular-nums text-[#111111]">
                  {resolvedAmountVnd !== null ? FORMAT_VND(resolvedAmountVnd) : '—'}
                </dd>
              </div>

              <div className="space-y-1">
                <dt className="text-[11px] font-medium uppercase tracking-[0.14em] text-[#666660]">
                  Cổng thanh toán
                </dt>
                <dd className="font-medium text-[#111111]">
                  {formatProviderLabel(resolvedProvider)}
                </dd>
              </div>

              <div className="space-y-1">
                <dt className="text-[11px] font-medium uppercase tracking-[0.14em] text-[#666660]">
                  Trạng thái xác thực
                </dt>
                <dd className="font-mono text-xs tabular-nums text-[#666660]">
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
                className="mt-6 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E5E3] pb-3">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#111111]">
                    Quét mã QR hoặc chuyển khoản SePay · MB Bank
                  </p>
                  <span className="inline-flex items-center gap-1.5 rounded-none bg-[#15803D]/10 px-2.5 py-0.5 text-[11px] font-medium text-[#15803D]">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#15803D]" />
                    Đang tự động kiểm tra
                  </span>
                </div>

                {copiedToast ? (
                  <p
                    role="status"
                    className="mt-3 rounded-none bg-[#111111] px-3.5 py-2 text-xs font-medium text-[#FFFFFF]"
                  >
                    ✓ {copiedToast}
                  </p>
                ) : null}

                <div className="mt-4 grid items-start gap-5 sm:grid-cols-[190px_minmax(0,1fr)]">
                  <div className="mx-auto w-full max-w-[190px] rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-3 text-center">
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
                        className="aspect-square w-full rounded-none bg-[#FFFFFF] object-contain"
                      />
                    ) : (
                      <div className="flex aspect-square w-full flex-col items-center justify-center rounded-none border border-dashed border-[#D4D4D0] bg-[#FFFFFF] p-3 text-center">
                        <span className="text-sm font-semibold text-[#111111]">
                          SePay MB Bank
                        </span>
                        <span className="mt-1 font-mono text-xs font-semibold tabular-nums text-[#111111]">
                          {sepayBank.accountNo}
                        </span>
                      </div>
                    )}
                    <p className="mt-2 text-[11px] text-[#666660]">
                      Quét bằng app ngân hàng để điền sẵn số tiền &amp; nội dung.
                    </p>
                  </div>

                  <div className="min-w-0 space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-2 border-b border-[#E5E5E3] pb-2">
                      <div>
                        <span className="block text-[11px] text-[#666660]">Ngân hàng</span>
                        <strong className="text-[#111111]">{sepayBank.bankDisplay}</strong>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 border-b border-[#E5E5E3] pb-2">
                      <div>
                        <span className="block text-[11px] text-[#666660]">Số tài khoản</span>
                        <strong className="whitespace-nowrap font-mono text-sm tabular-nums text-[#111111]">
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
                        className={`shrink-0 whitespace-nowrap rounded-none border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          copiedField === 'accountNo'
                            ? 'border-[#15803D]/35 bg-[#15803D]/10 text-[#15803D]'
                            : 'border-[#D4D4D0] bg-[#FFFFFF] text-[#111111] hover:border-[#111111] hover:bg-[#F6F6F5]'
                        }`}
                      >
                        {copiedField === 'accountNo' ? '✓ Đã chép' : 'Sao chép'}
                      </button>
                    </div>

                    <div className="flex items-center justify-between gap-2 border-b border-[#E5E5E3] pb-2">
                      <div>
                        <span className="block text-[11px] text-[#666660]">Chủ tài khoản</span>
                        <strong className="uppercase text-[#111111]">
                          {sepayBank.accountName}
                        </strong>
                      </div>
                    </div>

                    {resolvedAmountVnd !== null ? (
                      <div className="flex items-center justify-between gap-2 border-b border-[#E5E5E3] pb-2">
                        <div>
                          <span className="block text-[11px] text-[#666660]">Số tiền</span>
                          <strong className="whitespace-nowrap font-mono text-sm tabular-nums text-[#111111]">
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
                          className={`shrink-0 whitespace-nowrap rounded-none border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                            copiedField === 'amount'
                              ? 'border-[#15803D]/35 bg-[#15803D]/10 text-[#15803D]'
                              : 'border-[#D4D4D0] bg-[#FFFFFF] text-[#111111] hover:border-[#111111] hover:bg-[#F6F6F5]'
                          }`}
                        >
                          {copiedField === 'amount' ? '✓ Đã chép' : 'Sao chép'}
                        </button>
                      </div>
                    ) : null}

                    <div className="rounded-none border border-[#D4D4D0] bg-[#F6F6F5] p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="block text-[10px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
                            Nội dung chuyển khoản
                          </span>
                          <code className="mt-1 inline-block rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-2 py-0.5 font-mono text-xs font-semibold text-[#111111]">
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
                          className={`shrink-0 whitespace-nowrap rounded-none px-2.5 py-1 text-[11px] font-medium transition-colors ${
                            copiedField === 'content'
                              ? 'bg-[#15803D] text-[#FFFFFF]'
                              : 'bg-[#1C2024] text-[#FFFFFF] hover:bg-[#000000]'
                          }`}
                        >
                          {copiedField === 'content' ? '✓ Đã chép' : 'Sao chép'}
                        </button>
                      </div>
                      <p className="mt-1.5 text-[11px] text-[#666660]">
                        Giữ nguyên nội dung chuyển khoản để SePay tự động xác nhận đơn trong 5–15
                        giây.
                      </p>
                    </div>
                  </div>
                </div>

                {sepayCheckNotice ? (
                  <p
                    role="status"
                    className="mt-3 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-3.5 py-2 text-xs text-[#111111]"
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
                  className="inline-flex items-center justify-center rounded-none bg-[#1C2024] px-5 py-3 text-xs font-semibold uppercase tracking-[0.1em] text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:opacity-50"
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
                      ? 'inline-flex items-center justify-center rounded-none border border-[#D4D4D0] bg-[#FFFFFF] px-5 py-3 text-xs font-semibold uppercase tracking-[0.1em] text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]'
                      : 'inline-flex items-center justify-center rounded-none bg-[#1C2024] px-5 py-3 text-xs font-semibold uppercase tracking-[0.1em] text-[#FFFFFF] transition-colors hover:bg-[#000000]'
                  }
                >
                  Theo dõi đơn hàng #{resolvedOrderCode}
                </Link>
              ) : null}

              {(visualState === 'PENDING' && !isSePayFlow) || networkError ? (
                <button
                  type="button"
                  onClick={() => void verifyReturn()}
                  className="inline-flex items-center justify-center rounded-none border border-[#D4D4D0] bg-[#F6F6F5] px-5 py-3 text-xs font-semibold uppercase tracking-[0.1em] text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#E5E5E3]"
                >
                  Kiểm tra lại trạng thái
                </button>
              ) : null}

              {visualState !== 'SUCCESS' ? (
                <Link
                  href="/thanh-toan"
                  className="inline-flex items-center justify-center rounded-none border border-[#D4D4D0] bg-[#FFFFFF] px-5 py-3 text-xs font-semibold uppercase tracking-[0.1em] text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
                >
                  Quay lại trang thanh toán
                </Link>
              ) : (
                <Link
                  href="/bo-suu-tap"
                  className="inline-flex items-center justify-center rounded-none border border-[#D4D4D0] bg-[#FFFFFF] px-5 py-3 text-xs font-semibold uppercase tracking-[0.1em] text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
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
