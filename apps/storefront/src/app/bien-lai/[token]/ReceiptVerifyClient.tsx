'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import {
  ReceiptType,
  type PublicReceiptVerifyResponse,
} from '@atelier/contracts';
import {
  buildTryVibeReceiptViewModelFromPublicVerify,
  TryVibeReceiptDocumentView,
} from '@/features/orders/TryVibeReceiptDocumentView';
import { apiDownloadFile, apiFetch } from '@/lib/api-client';

export interface ReceiptVerifyClientProps {
  token: string;
}

const RECEIPT_TYPE_LABELS: Record<string, { label: string; badgeClass: string }> = {
  [ReceiptType.PAYMENT]: {
    label: 'Biên lai Bán hàng',
    badgeClass: 'border-[#15803D]/35 bg-[#F0FDF4] text-[#15803D]',
  },
  [ReceiptType.COD_COLLECTED]: {
    label: 'Biên lai Thu hộ COD',
    badgeClass: 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]',
  },
  [ReceiptType.REFUND_VOUCHER]: {
    label: 'Biên lai Hoàn tiền (RMA)',
    badgeClass: 'border-amber-400/70 bg-amber-50 text-amber-950',
  },
};

export function ReceiptVerifyClient({ token }: ReceiptVerifyClientProps) {
  const [loading, setLoading] = useState(true);
  const [receipt, setReceipt] = useState<PublicReceiptVerifyResponse | null>(null);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [downloadFeedback, setDownloadFeedback] = useState<string | null>(null);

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

  const receiptViewModel = useMemo(
    () =>
      receipt
        ? buildTryVibeReceiptViewModelFromPublicVerify(receipt, token)
        : null,
    [receipt, token],
  );

  const handleDownloadPdf = async () => {
    if (!receipt || downloadingPdf) return;
    setDownloadingPdf(true);
    setDownloadFeedback(null);

    const res = await apiDownloadFile(
      `/bff/v1/storefront/receipts/verify/${encodeURIComponent(token.trim())}/pdf`,
      `Bien-lai-TryVibe-${receipt.receiptNumber}.pdf`,
      { skipAuthRefresh: true },
    );

    setDownloadingPdf(false);
    if (!res.ok) {
      setDownloadFeedback(
        res.error?.message || 'Không thể tải tệp PDF biên lai lúc này. Vui lòng thử lại.',
      );
      return;
    }
    setDownloadFeedback(
      `Đã tải xuống tệp PDF: ${res.filename ?? `Bien-lai-TryVibe-${receipt.receiptNumber}.pdf`}`,
    );
  };

  if (loading) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-16 text-center sm:px-6">
        <div className="rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-10 shadow-xs">
          <p className="eyebrow text-[#666660]">Xác thực Chứng từ Điện tử · TryVibe Fashion Store</p>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-[#111111] sm:text-3xl">
            Đang kiểm tra chữ ký số HMAC-SHA256...
          </h1>
          <p className="mt-3 text-xs text-[#666660]">
            Hệ thống đang đối chiếu toàn vẹn dữ liệu biên lai với sổ cái TryVibe Fashion Store.
          </p>
        </div>
      </div>
    );
  }

  if (!receipt || !receiptViewModel) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-12 sm:px-6 lg:py-16">
        <section
          data-testid="receipt-verify-tampered"
          className="rounded-xl border border-[#C81E1E]/35 bg-[#FEF2F2] p-7 shadow-xs sm:p-10"
        >
          <div className="inline-flex items-center gap-2 rounded-lg border border-[#C81E1E]/35 bg-[#FFFFFF] px-3.5 py-1.5 text-xs font-semibold text-[#C81E1E] whitespace-nowrap tabular-nums">
            <span className="h-2 w-2 rounded-full bg-[#C81E1E]" />
            Cảnh báo toàn vẹn dữ liệu (HTTP {errorStatus ?? 400})
          </div>

          <h1 className="mt-4 text-3xl font-semibold tracking-tight text-[#111111]">
            Biên lai không hợp lệ hoặc đã bị chỉnh sửa
          </h1>

          <p className="mt-3 text-sm leading-relaxed text-[#C81E1E]">
            {errorMessage ||
              'Mã QR hoặc chữ ký số HMAC-SHA256 của biên lai này không khớp với bản ghi gốc tại hệ thống TryVibe Fashion Store.'}
          </p>

          <div className="mt-6 rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] p-4 text-xs text-[#666660]">
            <p className="font-semibold text-[#111111]">Khuyến nghị bảo mật:</p>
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
            <Link
              href="/tra-cuu-don-hang"
              className="inline-flex items-center justify-center rounded-lg bg-[#111111] px-5 py-2.5 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#27272A]"
            >
              Tra cứu đơn hàng chính thức
            </Link>
            <Link
              href="/"
              className="inline-flex items-center justify-center rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-5 py-2.5 text-xs font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
            >
              Về trang chủ TryVibe Fashion Store
            </Link>
          </div>
        </section>
      </div>
    );
  }

  const typeMeta = RECEIPT_TYPE_LABELS[receipt.receiptType] ?? {
    label: receipt.receiptType,
    badgeClass: 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]',
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-10 sm:px-6 lg:py-14">
      <style>{`
        @media print {
          body * { visibility: hidden !important; }
          #tryvibe-public-verify-sheet, #tryvibe-public-verify-sheet * {
            visibility: visible !important;
          }
          #tryvibe-public-verify-sheet {
            position: fixed !important;
            inset: 0 !important;
            width: 100% !important;
            max-width: none !important;
            margin: 0 !important;
            padding: 10mm !important;
            background: #FFFFFF !important;
            box-shadow: none !important;
          }
        }
      `}</style>

      {/* HMAC-SHA256 Verification Banner of TryVibe Fashion Store */}
      <section
        data-testid="receipt-verify-valid"
        className="rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-6 shadow-xs sm:p-8 print:hidden"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span
                data-testid="receipt-verified-badge"
                className="inline-flex items-center gap-2 rounded-lg border border-[#15803D]/35 bg-[#F0FDF4] px-3.5 py-1 text-xs font-semibold text-[#15803D] whitespace-nowrap"
              >
                <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[#15803D] text-[10px] text-[#FFFFFF]">
                  ✓
                </span>
                Xác thực chữ ký số HMAC-SHA256 hợp lệ · TryVibe Fashion Store
              </span>
              <span
                className={`whitespace-nowrap rounded-lg border px-3 py-1 text-[11px] font-medium ${typeMeta.badgeClass}`}
              >
                {typeMeta.label}
              </span>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-3">
              <div className="inline-flex flex-col leading-none">
                <span className="text-xl font-bold tracking-tight text-[#111111]">
                  TryVibe
                </span>
                <span className="mt-0.5 font-mono text-[8.5px] uppercase tracking-[0.26em] text-[#666660]">
                  FASHION STORE
                </span>
              </div>
              <span className="h-6 w-px bg-[#E5E5E3]" aria-hidden="true" />
              <h1 className="text-2xl font-semibold tracking-tight text-[#111111] sm:text-3xl">
                Biên lai chính thức <span className="font-mono whitespace-nowrap tabular-nums">#{receipt.receiptNumber}</span>
              </h1>
            </div>
            <p className="mt-1.5 text-xs text-[#666660]">
              Đơn hàng{' '}
              <code className="whitespace-nowrap rounded bg-[#F6F6F5] px-2 py-0.5 font-mono font-semibold text-[#111111]">
                #{receipt.orderCode}
              </code>{' '}
              · Đối chiếu sổ cái lúc{' '}
              <span className="whitespace-nowrap tabular-nums">
                {new Date(receipt.verifiedAt).toLocaleString('vi-VN')}
              </span>
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => window.print()}
              className="whitespace-nowrap rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-2.5 text-xs font-semibold text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
            >
              In biên lai
            </button>
            <button
              type="button"
              data-testid="receipt-verify-download-pdf-btn"
              disabled={downloadingPdf}
              onClick={() => void handleDownloadPdf()}
              className="whitespace-nowrap rounded-lg bg-[#111111] px-5 py-2.5 text-xs font-semibold text-[#FFFFFF] transition-colors hover:bg-[#27272A] disabled:opacity-50"
            >
              {downloadingPdf ? 'Đang tải tệp PDF...' : 'Tải Biên lai PDF gốc'}
            </button>
          </div>
        </div>

        {downloadFeedback ? (
          <p
            role="status"
            className="mt-4 rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-4 py-2.5 text-xs text-[#111111]"
          >
            {downloadFeedback}
          </p>
        ) : null}

        <div
          data-testid="receipt-verify-masked-pii"
          className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-4 py-2.5 text-[11px] text-[#666660]"
        >
          <span>
            <strong className="text-[#111111]">Bảo vệ quyền riêng tư trên cổng QR công khai:</strong>{' '}
            Số điện thoại (
            <code className="whitespace-nowrap font-mono font-semibold tabular-nums text-[#111111]">
              {receiptViewModel.buyerPhone}
            </code>
            ) và địa chỉ số nhà đã được che tự động.
          </span>
          <Link
            href="/tra-cuu-don-hang"
            className="shrink-0 font-semibold text-[#111111] underline underline-offset-4 hover:text-[#666660]"
          >
            Tra cứu hành trình đơn hàng →
          </Link>
        </div>
      </section>

      {/* Embedded Branded TryVibe Receipt Document Sheet */}
      <TryVibeReceiptDocumentView
        receipt={receiptViewModel}
        printableId="tryvibe-public-verify-sheet"
      />
    </div>
  );
}
