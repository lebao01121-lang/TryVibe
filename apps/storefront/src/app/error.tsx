'use client';

import Link from 'next/link';
import { useEffect } from 'react';

const CHUNK_RELOAD_STORAGE_KEY = 'atelier_chunk_reload_ts';
const CHUNK_RELOAD_TTL_MS = 15_000;

function isChunkLoadError(
  error: (Error & { digest?: string }) | null | undefined,
): boolean {
  if (!error) return false;
  if (error.name === 'ChunkLoadError') return true;
  const message = typeof error.message === 'string' ? error.message : '';
  return /Loading chunk [\w-]+ failed|Failed to fetch dynamically imported module|Importing a module script failed/i.test(
    message,
  );
}

export interface StorefrontErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

export default function StorefrontError({
  error,
  reset,
}: StorefrontErrorProps) {
  const chunkError = isChunkLoadError(error);

  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') {
      console.error('[StorefrontError]', error);
    }

    if (!chunkError || typeof window === 'undefined') {
      return;
    }

    try {
      const now = Date.now();
      const rawLast = window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY);
      const lastTs = rawLast ? Number.parseInt(rawLast, 10) : 0;
      if (!Number.isFinite(lastTs) || now - lastTs > CHUNK_RELOAD_TTL_MS) {
        window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(now));
        window.location.reload();
      }
    } catch {
      // Ignore storage errors in restricted browsing contexts
    }
  }, [chunkError, error]);

  const handleRetry = () => {
    if (chunkError && typeof window !== 'undefined') {
      window.location.reload();
      return;
    }
    reset();
  };

  return (
    <section
      className="relative flex min-h-[100svh] items-center justify-center overflow-hidden bg-[#FFFFFF] px-6 py-24 text-[#111111]"
      role="alert"
      aria-live="assertive"
      data-nav-theme="light"
    >
      <div className="relative z-10 w-full max-w-lg rounded-2xl border border-[#E5E5E3] bg-[#F6F6F5] p-8 text-center shadow-sm sm:p-10">
        <div className="mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-xl bg-[#111111] text-sm font-bold tracking-wider text-[#FFFFFF]">
          TV
        </div>

        <p className="atelier-eyebrow text-[#666660]">
          TryVibe · Fashion Store
        </p>

        <h1 className="mt-2.5 text-2xl leading-tight font-semibold text-[#111111] sm:text-3xl">
          Không gian đang tạm gián đoạn
        </h1>

        <p className="mx-auto mt-3 max-w-md text-sm leading-relaxed text-[#666660]">
          Một chi tiết hiển thị vừa gặp sự cố ngoài dự kiến. Bạn có thể tải lại
          trang ngay lập tức hoặc quay về trang chủ TryVibe.
        </p>

        {error?.digest ? (
          <p className="mt-4 inline-block rounded-md border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-1 font-mono text-[11px] text-[#666660]">
            Mã tham chiếu: {error.digest}
          </p>
        ) : null}

        <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={handleRetry}
            className="rounded-lg bg-[#111111] px-6 py-2.5 text-xs font-semibold tracking-wide uppercase text-[#FFFFFF] transition-colors hover:bg-[#27272A]"
          >
            Thử tải lại
          </button>

          <Link
            href="/"
            className="rounded-lg border border-[#D4D4D0] bg-[#FFFFFF] px-6 py-2.5 text-xs font-semibold tracking-wide uppercase text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
          >
            Về Trang Chủ
          </Link>
        </div>
      </div>
    </section>
  );
}
