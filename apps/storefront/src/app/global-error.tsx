'use client';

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

export interface GlobalErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

export default function GlobalError({ error, reset }: GlobalErrorProps) {
  const chunkError = isChunkLoadError(error);

  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') {
      console.error('[GlobalStorefrontError]', error);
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
    <html lang="vi">
      <body
        style={{
          margin: 0,
          minHeight: '100svh',
          backgroundColor: '#FFFFFF',
          color: '#111111',
          fontFamily: 'system-ui, -apple-system, sans-serif',
        }}
      >
        <section
          className="relative flex min-h-[100svh] items-center justify-center overflow-hidden bg-[#FFFFFF] px-6 py-24 text-[#111111]"
          role="alert"
          aria-live="assertive"
          style={{
            position: 'relative',
            display: 'flex',
            minHeight: '100svh',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '6rem 1.5rem',
            backgroundColor: '#FFFFFF',
            color: '#111111',
          }}
        >
          <div
            className="relative z-10 w-full max-w-lg rounded-2xl border border-[#E5E5E3] bg-[#F6F6F5] p-8 text-center sm:p-10"
            style={{
              position: 'relative',
              zIndex: 10,
              width: '100%',
              maxWidth: '32rem',
              borderRadius: '16px',
              border: '1px solid #E5E5E3',
              backgroundColor: '#F6F6F5',
              padding: '2.25rem 2rem',
              textAlign: 'center',
            }}
          >
            <div
              className="mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-xl bg-[#111111] text-sm font-bold tracking-wider text-[#FFFFFF]"
              style={{
                margin: '0 auto 1.25rem',
                display: 'flex',
                height: '3rem',
                width: '3rem',
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: '12px',
                backgroundColor: '#111111',
                fontSize: '0.875rem',
                fontWeight: 700,
                letterSpacing: '0.06em',
                color: '#FFFFFF',
              }}
            >
              TV
            </div>

            <p
              className="atelier-eyebrow text-[#666660]"
              style={{
                fontSize: '0.6875rem',
                letterSpacing: '0.18em',
                textTransform: 'uppercase',
                fontWeight: 600,
                color: '#666660',
                margin: 0,
              }}
            >
              TryVibe · Fashion Store
            </p>

            <h1
              className="mt-2.5 text-2xl leading-tight font-semibold text-[#111111] sm:text-3xl"
              style={{
                marginTop: '0.75rem',
                marginBottom: 0,
                fontSize: '1.75rem',
                lineHeight: 1.2,
                fontWeight: 600,
                color: '#111111',
              }}
            >
              Không gian đang tạm gián đoạn
            </h1>

            <p
              className="mx-auto mt-3 max-w-md text-sm leading-relaxed text-[#666660]"
              style={{
                margin: '0.85rem auto 0',
                maxWidth: '28rem',
                fontSize: '0.875rem',
                lineHeight: 1.65,
                color: '#666660',
              }}
            >
              Một chi tiết hiển thị vừa gặp sự cố ngoài dự kiến. Bạn có thể tải
              lại trang ngay lập tức hoặc quay về trang chủ TryVibe.
            </p>

            {error?.digest ? (
              <p
                className="mt-4 inline-block rounded-md border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-1 font-mono text-[11px] text-[#666660]"
                style={{
                  marginTop: '1rem',
                  display: 'inline-block',
                  borderRadius: '6px',
                  border: '1px solid #E5E5E3',
                  backgroundColor: '#FFFFFF',
                  padding: '0.25rem 0.75rem',
                  fontFamily: 'monospace',
                  fontSize: '11px',
                  color: '#666660',
                }}
              >
                Mã tham chiếu: {error.digest}
              </p>
            ) : null}

            <div
              className="mt-7 flex flex-wrap items-center justify-center gap-3"
              style={{
                marginTop: '1.75rem',
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '0.75rem',
              }}
            >
              <button
                type="button"
                onClick={handleRetry}
                className="rounded-lg bg-[#111111] px-6 py-2.5 text-xs font-semibold tracking-wide uppercase text-[#FFFFFF] transition-colors hover:bg-[#27272A]"
                style={{
                  cursor: 'pointer',
                  border: 'none',
                  borderRadius: '8px',
                  backgroundColor: '#111111',
                  padding: '0.7rem 1.5rem',
                  fontSize: '0.75rem',
                  fontWeight: 600,
                  letterSpacing: '0.08em',
                  textTransform: 'uppercase',
                  color: '#FFFFFF',
                }}
              >
                Thử tải lại
              </button>

              <a
                href="/"
                className="rounded-lg border border-[#D4D4D0] bg-[#FFFFFF] px-6 py-2.5 text-xs font-semibold tracking-wide uppercase text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
                style={{
                  textDecoration: 'none',
                  borderRadius: '8px',
                  border: '1px solid #D4D4D0',
                  backgroundColor: '#FFFFFF',
                  padding: '0.7rem 1.5rem',
                  fontSize: '0.75rem',
                  fontWeight: 600,
                  letterSpacing: '0.08em',
                  textTransform: 'uppercase',
                  color: '#111111',
                }}
              >
                Về Trang Chủ
              </a>
            </div>
          </div>
        </section>
      </body>
    </html>
  );
}
