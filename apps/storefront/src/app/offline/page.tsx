'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

export default function OfflinePage() {
  const [isBackOnline, setIsBackOnline] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }

    const syncOnline = () => {
      setIsBackOnline(Boolean(window.navigator?.onLine));
    };

    syncOnline();
    window.addEventListener('online', syncOnline);
    window.addEventListener('offline', syncOnline);

    return () => {
      window.removeEventListener('online', syncOnline);
      window.removeEventListener('offline', syncOnline);
    };
  }, []);

  const handleReconnect = () => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  return (
    <section
      className="relative flex min-h-[100svh] items-center justify-center overflow-hidden bg-[#FFFFFF] px-6 py-24 text-[#111111]"
      role="status"
      aria-live="polite"
      data-nav-theme="light"
    >
      <div className="relative z-10 w-full max-w-xl rounded-none border border-[#E5E5E5] bg-[#F5F5F5] p-8 text-center shadow-[0_24px_64px_-40px_rgba(17,17,17,0.22)] sm:p-12">
        <div className="mx-auto mb-6 flex h-14 w-14 items-center justify-center rounded-none bg-[#111111] font-semibold tracking-[0.14em] text-xl text-[#FFFFFF]">
          TV
        </div>

        <p className="atelier-eyebrow text-[#666660]">
          TryVibe Fashion Store
        </p>

        <h1 className="mt-3 text-3xl leading-tight font-semibold tracking-tight text-[#111111] sm:text-4xl">
          Đang tạm mất kết nối mạng
        </h1>

        <p className="mx-auto mt-4 max-w-md text-sm leading-relaxed text-[#666660]">
          Thiết bị của bạn hiện đang ở chế độ ngoại tuyến nên chưa thể tải dữ
          liệu mới từ TryVibe Fashion Store. Vui lòng kiểm tra Wi-Fi hoặc mạng di động và thử
          kết nối lại.
        </p>

        <div className="mx-auto mt-6 max-w-md border border-[#E5E5E5] bg-[#FFFFFF] px-5 py-4 text-left">
          <p className="text-[11px] font-semibold tracking-[0.16em] uppercase text-[#111111]">
            Tủ đồ Studio luôn an toàn
          </p>
          <p className="mt-1.5 text-xs leading-relaxed text-[#666660]">
            Mọi bản phối đã lưu trong{' '}
            <span className="font-medium text-[#111111]">
              Thư viện Phòng Phối Đồ (Studio Library)
            </span>{' '}
            vẫn được lưu giữ nguyên vẹn cục bộ trên thiết bị này và sẽ đồng bộ
            ngay khi bạn trực tuyến trở lại.
          </p>
        </div>

        {isBackOnline ? (
          <p className="mt-4 inline-flex items-center gap-2 rounded-full border border-[#15803D]/30 bg-emerald-50 px-4 py-1.5 text-xs font-medium text-[#15803D]">
            <span
              className="h-2 w-2 rounded-full bg-[#15803D]"
              aria-hidden="true"
            />
            Kết nối mạng đã sẵn sàng trở lại
          </p>
        ) : null}

        <div className="mt-8 flex flex-wrap items-center justify-center gap-3.5">
          <button
            type="button"
            onClick={handleReconnect}
            className="cursor-pointer rounded-none bg-[#111111] px-7 py-3 text-xs font-semibold tracking-[0.16em] uppercase text-[#FFFFFF] transition-colors hover:bg-[#27272A]"
          >
            Thử kết nối lại
          </button>

          <Link
            href="/phoi-do"
            className="rounded-none border border-[#111111] bg-[#FFFFFF] px-7 py-3 text-xs font-semibold tracking-[0.16em] uppercase text-[#111111] transition-colors hover:bg-[#111111] hover:text-[#FFFFFF]"
          >
            Phòng Phối Đồ
          </Link>
        </div>
      </div>
    </section>
  );
}
