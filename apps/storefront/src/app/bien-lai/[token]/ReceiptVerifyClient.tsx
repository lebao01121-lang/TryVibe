'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ReceiptType,
  type PublicReceiptVerifyResponse,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { apiDownloadFile, apiFetch } from '@/lib/api-client';
import { FORMAT_VND } from '@/lib/catalog-data';
import { formatPaymentMethodVi } from '@/features/orders/shipment-helpers';

export interface ReceiptVerifyClientProps {
  token: string;
}

const RECEIPT_TYPE_LABELS: Record<string, { label: string; badgeClass: string }> = {
  [ReceiptType.PAYMENT]: {
    label: 'Biên lai Thanh toán',
    badgeClass: 'border-emerald-500/40 bg-emerald-50 text-emerald-900',
  },
  [ReceiptType.COD_COLLECTED]: {
    label: 'Biên lai Thu hộ COD',
    badgeClass: 'border-[#B08A4A]/50 bg-[#F4EBDA] text-[#5C431C]',
  },
  [ReceiptType.REFUND_VOUCHER]: {
    label: 'Phiếu Hoàn tiền (RMA)',
    badgeClass: 'border-amber-500/50 bg-amber-50 text-amber-950',
  },
};

export function ReceiptVerifyClient({ token }: ReceiptVerifyClientProps) {
  const [loading, setLoading] = useState(true);
  const [receipt, setReceipt] = useState<PublicReceiptVerifyResponse | null>(null);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [downloadFeedback, setDownloadFeedback] = useState<string | null>(null);
  const itemsSectionRef = useRef<HTMLDivElement | null>(null);

  const receiptItems = useMemo(
    () => (Array.isArray(receipt?.items) ? receipt.items : []),
    [receipt?.items],
  );
  const itemsPagination = usePagination(receiptItems, {
    initialPageSize: 10,
    resetDeps: [token],
  });

  useEffect(() => {
    let cancelled = false;

    const verify = async () => {
      setLoading(true);
      setErrorStatus(null);
      setErrorMessage(null);
      setReceipt(null);

      const cleanToken = token.trim();
      if (!cleanToken) {
        setErrorStatus(400);
        setErrorMessage('Thiếu mã xác thực biên lai trên đường dẫn QR.');
        setLoading(false);
        return;
      }

      const res = await apiFetch<PublicReceiptVerifyResponse>(
        `/bff/v1/storefront/receipts/verify/${encodeURIComponent(cleanToken)}`,
        { skipAuthRefresh: true, timeoutMs: 12_000 },
      );

      if (cancelled) return;

      if (res.ok && res.data && res.data.valid && res.data.signatureVerified) {
        setReceipt(res.data);
      } else {
        setErrorStatus(res.status || 400);
        setErrorMessage(
          res.error?.message ||
            'Chữ ký số HMAC-SHA256 không khớp hoặc mã biên lai đã bị chỉnh sửa.',
        );
      }
      setLoading(false);
    };

    void verify();
    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleDownloadPdf = async () => {
    if (!receipt || downloadingPdf) return;
    setDownloadingPdf(true);
    setDownloadFeedback(null);

    const res = await apiDownloadFile(
      `/bff/v1/storefront/receipts/verify/${encodeURIComponent(token.trim())}/pdf`,
      `bien-lai-${receipt.receiptNumber}.pdf`,
      { skipAuthRefresh: true },
    );

    setDownloadingPdf(false);
    if (!res.ok) {
      setDownloadFeedback(
        res.error?.message || 'Không thể tải tệp PDF biên lai lúc này. Vui lòng thử lại.',
      );
      return;
    }
    setDownloadFeedback(`Đã tải xuống tệp PDF: ${res.filename ?? `bien-lai-${receipt.receiptNumber}.pdf`}`);
  };

  if (loading) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-16 text-center sm:px-6">
        <div className="rounded-[28px] border border-[#B08A4A]/35 bg-white/95 p-10 shadow-sm">
          <p className="eyebrow text-[#8A672C]">Xác thực Chứng từ Điện tử · Atelier</p>
          <h1 className="mt-2 font-editorial text-3xl font-light text-[#1C1410]">
            Đang kiểm tra chữ ký số HMAC-SHA256...
          </h1>
          <p className="mt-3 text-xs text-[#7A6A5B]">
            Hệ thống đang đối chiếu toàn vẹn dữ liệu biên lai với sổ cái TryVibe Atelier.
          </p>
        </div>
      </div>
    );
  }

  if (!receipt) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-12 sm:px-6 lg:py-16">
        <section
          data-testid="receipt-verify-tampered"
          className="rounded-[28px] border border-[#8B2E2E]/45 bg-[#FFF5F4] p-7 shadow-md sm:p-10"
        >
          <div className="inline-flex items-center gap-2 rounded-full border border-[#8B2E2E]/40 bg-white px-4 py-1.5 text-xs font-semibold text-[#8B2E2E]">
            <span className="h-2 w-2 rounded-full bg-[#8B2E2E]" />
            Cảnh báo toàn vẹn dữ liệu (HTTP {errorStatus ?? 400})
          </div>

          <h1 className="mt-4 font-editorial text-4xl font-light text-[#1C1410]">
            Biên lai không hợp lệ hoặc đã bị chỉnh sửa
          </h1>

          <p className="mt-3 text-sm leading-relaxed text-[#5C2B2B]">
            {errorMessage ||
              'Mã QR hoặc chữ ký số HMAC-SHA256 của biên lai này không khớp với bản ghi gốc tại hệ thống TryVibe Fashion Atelier.'}
          </p>

          <div className="mt-6 rounded-2xl border border-[#8B2E2E]/25 bg-white/85 p-4 text-xs text-[#5C4B41]">
            <p className="font-medium text-[#1C1410]">Khuyến nghị bảo mật:</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>Kiểm tra lại đường dẫn hoặc quét lại mã QR trực tiếp từ tệp PDF biên lai gốc.</li>
              <li>
                Không tin tưởng bản chụp biên lai có dấu hiệu tẩy xóa số tiền, mã đơn hàng hoặc chữ
                ký xác thực.
              </li>
              <li>
                Nếu cần hỗ trợ đối soát giao dịch, hãy tra cứu trực tiếp bằng mã đơn hàng và số
                điện thoại đặt hàng.
              </li>
            </ul>
          </div>

          <div className="mt-7 flex flex-wrap gap-3">
            <Link href="/tra-cuu-don-hang" className="btn btn--gold !py-3 !text-xs">
              Tra cứu đơn hàng chính thức
            </Link>
            <Link href="/" className="btn btn--line !py-3 !text-xs">
              Về trang chủ Atelier
            </Link>
          </div>
        </section>
      </div>
    );
  }

  const typeMeta = RECEIPT_TYPE_LABELS[receipt.receiptType] ?? {
    label: receipt.receiptType,
    badgeClass: 'border-[#B08A4A]/45 bg-[#F4EBDA] text-[#5C431C]',
  };

  return (
    <div className="mx-auto max-w-4xl px-4 py-10 sm:px-6 lg:py-14">
      {/* Verified Header Banner */}
      <section
        data-testid="receipt-verify-valid"
        className="rounded-[28px] border border-[#B08A4A]/40 bg-white/95 p-6 shadow-md sm:p-9"
      >
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#B08A4A]/25 pb-6">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span
                data-testid="receipt-verified-badge"
                className="inline-flex items-center gap-2 rounded-full border border-emerald-600/45 bg-emerald-50 px-4 py-1 text-xs font-semibold text-emerald-900"
              >
                <span className="flex h-4 w-4 items-center justify-center rounded-full bg-emerald-700 text-[10px] text-white">
                  ✓
                </span>
                Chữ ký số HMAC-SHA256 hợp lệ
              </span>
              <span
                className={`rounded-full border px-3 py-1 text-[11px] font-medium ${typeMeta.badgeClass}`}
              >
                {typeMeta.label}
              </span>
            </div>

            <p className="mt-4 eyebrow text-[#8A672C]">
              Biên lai Điện tử Chính thức · TryVibe Fashion Atelier
            </p>
            <h1 className="mt-1 font-editorial text-4xl font-light text-[#1C1410] sm:text-5xl">
              {receipt.receiptNumber}
            </h1>
            <p className="mt-1.5 text-xs text-[#6B5B4C]">
              Đơn hàng{' '}
              <code className="rounded bg-[#FBF7EF] px-2 py-0.5 font-mono font-semibold text-[#1C1410]">
                #{receipt.orderCode}
              </code>{' '}
              · Thanh toán lúc {new Date(receipt.paidAt).toLocaleString('vi-VN')}
            </p>
          </div>

          <div className="flex flex-col items-start gap-2 sm:items-end">
            <button
              type="button"
              data-testid="receipt-verify-download-pdf-btn"
              disabled={downloadingPdf}
              onClick={() => void handleDownloadPdf()}
              className="btn btn--gold !px-5 !py-3 !text-xs disabled:opacity-50"
            >
              {downloadingPdf ? 'Đang tải tệp PDF...' : 'Tải Biên lai PDF gốc'}
            </button>
            <span className="font-mono text-[10px] text-[#7A6A5B]">
              Xác thực lúc: {new Date(receipt.verifiedAt).toLocaleString('vi-VN')}
            </span>
          </div>
        </div>

        {downloadFeedback ? (
          <p
            role="status"
            className="mt-4 rounded-xl border border-[#B08A4A]/40 bg-[#FBF7EF] px-4 py-2.5 text-xs text-[#2B2019]"
          >
            {downloadFeedback}
          </p>
        ) : null}

        {/* Total Highlight Strip */}
        <div className="mt-6 rounded-2xl border border-[#B08A4A]/35 bg-[#1C1410] p-5 text-[#FBF7EF]">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#EBCF8F]">
                Tổng giá trị ghi nhận trên biên lai
              </p>
              <p className="mt-1 text-xs text-[#FBF7EF]/75">
                Phương thức: <strong>{formatPaymentMethodVi(receipt.paymentMethod)}</strong>
              </p>
            </div>
            <p className="font-editorial text-4xl font-medium text-[#EBCF8F]">
              {FORMAT_VND(receipt.amountVnd)}
            </p>
          </div>
          {receipt.amountInWordsVi ? (
            <p className="mt-2 border-t border-[#EBCF8F]/20 pt-2 text-xs italic text-[#FBF7EF]/85">
              Bằng chữ: {receipt.amountInWordsVi}
            </p>
          ) : null}
        </div>

        {/* Seller & Masked Buyer PII Grid */}
        <div className="mt-6 grid gap-4 md:grid-cols-2">
          <div className="rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/75 p-5 text-xs">
            <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[#8A672C]">
              Đơn vị phát hành (Người bán)
            </p>
            <p className="mt-2 font-editorial text-xl font-medium text-[#1C1410]">
              {receipt.sellerName}
            </p>
            <p className="mt-1 text-[#5C4B41]">
              Mã số thuế:{' '}
              <code className="font-mono font-semibold text-[#1C1410]">
                {receipt.sellerTaxCode}
              </code>
            </p>
            {receipt.sellerAddress ? (
              <p className="mt-1 text-[#6B5B4C]">{receipt.sellerAddress}</p>
            ) : null}
          </div>

          <div
            data-testid="receipt-verify-masked-pii"
            className="rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/75 p-5 text-xs"
          >
            <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[#8A672C]">
              Khách hàng (Dữ liệu nhạy cảm đã che bảo mật)
            </p>
            <p className="mt-2 font-medium text-[#1C1410]">
              {receipt.maskedBuyerName || 'Khách hàng TryVibe Atelier'}
            </p>
            {receipt.maskedPhone ? (
              <p className="mt-1 font-mono text-[11px] text-[#5C4B41]">
                SĐT: {receipt.maskedPhone}
              </p>
            ) : null}
            {receipt.maskedEmail ? (
              <p className="mt-0.5 font-mono text-[11px] text-[#5C4B41]">
                Email: {receipt.maskedEmail}
              </p>
            ) : null}
            {receipt.maskedAddress ? (
              <p className="mt-1 text-[#6B5B4C]">{receipt.maskedAddress}</p>
            ) : null}
          </div>
        </div>

        {/* Itemized Snapshot */}
        {receiptItems.length > 0 ? (
          <div
            ref={itemsSectionRef}
            className="mt-6 scroll-mt-28 rounded-2xl border border-[#B08A4A]/25 bg-white p-5"
          >
            <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[#8A672C]">
              Danh mục thiết kế ({receiptItems.length} dòng)
            </p>
            <div className="mt-3 w-full overflow-x-auto">
              <table className="w-full min-w-[500px] text-left text-xs">
                <thead>
                  <tr className="border-b border-[#B08A4A]/20 text-[10px] uppercase tracking-[0.14em] text-[#7A6A5B]">
                    <th className="pb-2 pr-3 font-medium">Thiết kế</th>
                    <th className="whitespace-nowrap pb-2 px-3 text-center font-medium">SL</th>
                    <th className="whitespace-nowrap pb-2 px-3 text-right font-medium">Đơn giá</th>
                    <th className="whitespace-nowrap pb-2 pl-3 text-right font-medium">Thành tiền</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#B08A4A]/15 text-[#2B2019]">
                  {itemsPagination.pageItems.map((item, idx) => (
                    <tr key={`${item.skuCode ?? item.productName}-${itemsPagination.startItem + idx}`}>
                      <td className="py-2.5 pr-3">
                        <p className="font-medium text-[#1C1410]">{item.productName}</p>
                        <p className="text-[11px] text-[#7A6A5B]">
                          {[
                            item.colorName,
                            item.sizeCode ? `Size ${item.sizeCode}` : null,
                            item.skuCode,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      </td>
                      <td className="whitespace-nowrap py-2.5 px-3 text-center font-mono tabular-nums">{item.qty}</td>
                      <td className="whitespace-nowrap py-2.5 px-3 text-right font-mono tabular-nums">
                        {FORMAT_VND(item.unitPriceVnd)}
                      </td>
                      <td className="whitespace-nowrap py-2.5 pl-3 text-right font-medium tabular-nums text-[#1C1410]">
                        {FORMAT_VND(item.lineTotalVnd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <PaginationBar
              page={itemsPagination.page}
              totalPages={itemsPagination.totalPages}
              totalItems={itemsPagination.totalItems}
              pageSize={itemsPagination.pageSize}
              pageSizeOptions={[10, 20]}
              itemLabel="dòng thiết kế"
              compact
              scrollTargetRef={itemsSectionRef}
              ariaLabel="Phân trang danh mục thiết kế biên lai"
              onPageChange={itemsPagination.setPage}
              onPageSizeChange={itemsPagination.setPageSize}
            />

            {(receipt.subtotalVnd != null ||
              (receipt.discountVnd != null && receipt.discountVnd > 0) ||
              (receipt.shippingFeeVnd != null && receipt.shippingFeeVnd > 0)) ? (
              <div className="mt-4 space-y-1.5 border-t border-[#B08A4A]/20 pt-3 text-xs text-[#5C4B41]">
                {receipt.subtotalVnd != null ? (
                  <div className="flex justify-between">
                    <span>Tạm tính</span>
                    <span>{FORMAT_VND(receipt.subtotalVnd)}</span>
                  </div>
                ) : null}
                {receipt.discountVnd != null && receipt.discountVnd > 0 ? (
                  <div className="flex justify-between text-emerald-800">
                    <span>Ưu đãi áp dụng</span>
                    <span>−{FORMAT_VND(receipt.discountVnd)}</span>
                  </div>
                ) : null}
                {receipt.shippingFeeVnd != null && receipt.shippingFeeVnd > 0 ? (
                  <div className="flex justify-between">
                    <span>Phí vận chuyển</span>
                    <span>+{FORMAT_VND(receipt.shippingFeeVnd)}</span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Cryptographic Fingerprint Footer */}
        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#B08A4A]/25 bg-[#F4EBDA]/65 px-4 py-3 text-[11px] text-[#5C4B41]">
          <div className="min-w-0">
            <span className="font-semibold text-[#1C1410]">Dấu vân tay chữ ký số HMAC-SHA256: </span>
            <code className="break-all font-mono text-[#5C431C]">
              {receipt.hmacFingerprint || `${token.slice(0, 18)}…`}
            </code>
          </div>
          <Link
            href="/tra-cuu-don-hang"
            className="shrink-0 font-medium text-[#8A672C] underline underline-offset-4 hover:text-[#1C1410]"
          >
            Tra cứu hành trình đơn hàng →
          </Link>
        </div>
      </section>
    </div>
  );
}
