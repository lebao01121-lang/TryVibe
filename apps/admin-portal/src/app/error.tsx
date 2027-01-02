'use client';

import { useEffect } from 'react';

interface AdminErrorBoundaryProps {
  error: Error & { digest?: string };
  reset: () => void;
}

export default function AdminPortalError({
  error,
  reset,
}: AdminErrorBoundaryProps) {
  useEffect(() => {
    // Keep error traceable in browser diagnostics during operational support
    console.error('[admin-portal] boundary caught:', error);
  }, [error]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#F6F6F7] px-6 py-16 text-[#111111]">
      <div className="w-full max-w-lg rounded-2xl border border-[#E5E5E3] bg-[#FFFFFF] p-8 shadow-xs">
        <p className="ledger-eyebrow text-[#C81E1E]">
          ADMIN_PORTAL · Runtime Boundary
        </p>
        <h1 className="mt-2 text-2xl font-semibold text-[#111111]">
          Phân hệ điều hành gặp gián đoạn tạm thời
        </h1>
        <p className="mt-3 text-xs leading-relaxed text-[#666660]">
          {error.message ||
            'Đã xảy ra sự cố hiển thị ngoài dự kiến. Dữ liệu hệ thống an toàn — bạn có thể khôi phục phiên làm việc ngay bên dưới.'}
        </p>
        {error.digest ? (
          <p className="mt-3 rounded-lg border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-2 font-mono text-[11px] text-[#666660]">
            Mã truy vết: {error.digest}
          </p>
        ) : null}
        <div className="mt-6 flex flex-wrap gap-3">
          <button
            type="button"
            onClick={reset}
            className="rounded-lg bg-[#111111] px-5 py-2.5 text-xs font-semibold uppercase tracking-wide text-[#FFFFFF] hover:bg-[#27272A]"
          >
            Thử tải lại phân hệ
          </button>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-lg border border-[#D4D4D0] bg-[#FFFFFF] px-5 py-2.5 text-xs font-medium text-[#111111] hover:border-[#111111] hover:bg-[#F6F6F5]"
          >
            Tải lại toàn trang
          </button>
        </div>
      </div>
    </div>
  );
}
