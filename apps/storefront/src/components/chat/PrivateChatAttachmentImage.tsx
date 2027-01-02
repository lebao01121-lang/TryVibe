'use client';

import { useEffect, useState } from 'react';
import { HTTP_HEADERS } from '@atelier/contracts';
import { getStoredSession } from '@/lib/api-client';
import { getOrCreateGuestSessionId } from '@/lib/guest-session';
import {
  isSafeStorefrontAttachmentPath,
  sanitizeServerAttachmentImageUrl,
} from './storefront-chat-api';

export interface PrivateChatAttachmentImageProps {
  redactedUrl?: string | null;
  imageUrl?: string | null;
  alt: string;
  caption?: string | null;
  piiRedacted?: boolean;
  tone?: 'dark' | 'light';
  testId?: string;
}

export function PrivateChatAttachmentImage({
  redactedUrl,
  imageUrl,
  alt,
  caption,
  piiRedacted = false,
  tone = 'light',
  testId = 'storefront-chat-attachment-image',
}: PrivateChatAttachmentImageProps) {
  const trimmedImageUrl =
    sanitizeServerAttachmentImageUrl(redactedUrl) ||
    sanitizeServerAttachmentImageUrl(imageUrl);
  const isUrlShredded = trimmedImageUrl.length === 0;

  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(!isUrlShredded);
  const [shredded, setShredded] = useState<boolean>(isUrlShredded);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState<number>(0);
  const [lightboxOpen, setLightboxOpen] = useState<boolean>(false);

  useEffect(() => {
    if (!trimmedImageUrl) {
      setObjectUrl(null);
      setErrorMsg(null);
      setShredded(true);
      setLoading(false);
      setLightboxOpen(false);
      return undefined;
    }

    let cancelled = false;
    let createdUrl: string | null = null;
    const controller = new AbortController();

    setShredded(false);
    setLoading(true);
    setErrorMsg(null);

    void (async () => {
      try {
        if (!isSafeStorefrontAttachmentPath(trimmedImageUrl)) {
          if (!cancelled) {
            setObjectUrl(null);
            setErrorMsg('Đường dẫn ảnh minh chứng không hợp lệ.');
            setLoading(false);
          }
          return;
        }
        if (
          typeof window !== 'undefined' &&
          typeof window.location?.origin === 'string' &&
          /^https?:\/\//i.test(window.location.origin)
        ) {
          const resolved = new URL(trimmedImageUrl, window.location.origin);
          if (resolved.origin !== window.location.origin) {
            if (!cancelled) {
              setObjectUrl(null);
              setErrorMsg('Đường dẫn ảnh minh chứng không hợp lệ.');
              setLoading(false);
            }
            return;
          }
        }

        const headers = new Headers({
          Accept: 'image/png, image/jpeg, image/webp, image/*;q=0.8',
          [HTTP_HEADERS.GUEST_SESSION_ID]: getOrCreateGuestSessionId(),
        });
        const token = getStoredSession()?.accessToken;
        if (token) {
          headers.set(HTTP_HEADERS.AUTHORIZATION, `Bearer ${token}`);
        }

        const response = await fetch(trimmedImageUrl, {
          method: 'GET',
          credentials: 'include',
          headers,
          signal: controller.signal,
        });

        if (!response.ok) {
          if (!cancelled) {
            setObjectUrl(null);
            if (response.status === 410) {
              setShredded(true);
              setErrorMsg(null);
              setLightboxOpen(false);
            } else {
              setErrorMsg(
                response.status === 404
                  ? 'Ảnh minh chứng không còn tồn tại hoặc đã bị xóa.'
                  : 'Không thể tải ảnh minh chứng bảo mật.',
              );
            }
            setLoading(false);
          }
          return;
        }

        const blob = await response.blob();
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        setObjectUrl(null);
        setErrorMsg('Không thể kết nối để tải ảnh minh chứng.');
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [trimmedImageUrl, retryNonce]);

  useEffect(() => {
    if (!lightboxOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setLightboxOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true });
    };
  }, [lightboxOpen]);

  const isDarkSurface = tone === 'dark';

  return (
    <>
      <div
        data-testid={testId}
        className={`overflow-hidden rounded-xl border ${
          isDarkSurface
            ? 'border-white/20 bg-[#18181B]'
            : 'border-[#E5E5E3] bg-[#F6F6F5]'
        }`}
      >
        {isUrlShredded || shredded ? (
          <div
            role="status"
            data-testid={`${testId}-shredded`}
            title="Ảnh bảo mật đã được tự động xóa theo quy định"
            className={`flex items-center justify-center gap-2 px-3 py-3 text-center text-[11px] font-medium ${
              isDarkSurface
                ? 'bg-[#18181B] text-white/75'
                : 'bg-[#F6F6F5] text-[#666660]'
            }`}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.8}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 opacity-80"
            >
              <rect x="4" y="11" width="16" height="10" rx="2" />
              <path d="M8 11V7a4 4 0 1 1 8 0v4" />
            </svg>
            <span className="leading-snug">
              Ảnh bảo mật đã được tự động xóa theo quy định
            </span>
          </div>
        ) : loading ? (
          <div className="flex h-36 w-full min-w-[180px] flex-col items-center justify-center gap-1.5 px-3 text-center">
            <span
              className={`h-4 w-4 animate-spin rounded-full border-2 border-t-transparent ${
                isDarkSurface ? 'border-white' : 'border-[#111111]'
              }`}
            />
            <span
              className={`text-[10.5px] ${
                isDarkSurface ? 'text-white/75' : 'text-[#666660]'
              }`}
            >
              Đang tải ảnh bảo mật...
            </span>
          </div>
        ) : objectUrl ? (
          <button
            type="button"
            onClick={() => setLightboxOpen(true)}
            aria-label={`Phóng to ảnh: ${alt}`}
            className="group relative block w-full cursor-zoom-in overflow-hidden text-left focus:outline-none"
          >
            <img
              src={objectUrl}
              alt={alt}
              className="max-h-48 w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
            />
            {piiRedacted ? (
              <span
                data-testid={`${testId}-pii-chip`}
                className="pointer-events-none absolute top-2 left-2 rounded-full bg-[#111111]/85 px-2 py-0.5 text-[9.5px] font-medium text-[#FFFFFF] backdrop-blur-xs"
              >
                🔒 Đã che thông tin nhạy cảm
              </span>
            ) : null}
            <span className="pointer-events-none absolute right-2 bottom-2 rounded-full bg-[#111111]/85 px-2 py-0.5 text-[9.5px] font-medium text-[#FFFFFF] backdrop-blur-xs">
              Phóng to
            </span>
          </button>
        ) : (
          <div className="flex flex-col items-center justify-center gap-1.5 px-3 py-4 text-center">
            <p
              className={`text-[11px] ${
                isDarkSurface ? 'text-white/80' : 'text-[#666660]'
              }`}
            >
              {errorMsg || 'Không hiển thị được ảnh.'}
            </p>
            <button
              type="button"
              onClick={() => setRetryNonce((n) => n + 1)}
              className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[10px] font-medium transition-colors ${
                isDarkSurface
                  ? 'border-white/35 text-[#FFFFFF] hover:bg-white/15'
                  : 'border-[#111111]/30 text-[#111111] hover:bg-[#E5E5E3]/50'
              }`}
            >
              Tải lại
            </button>
          </div>
        )}
      </div>

      {lightboxOpen && objectUrl ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Xem ảnh bảo mật đã che thông tin nhạy cảm"
          data-testid="storefront-chat-attachment-lightbox"
          onClick={() => setLightboxOpen(false)}
          className="fixed inset-0 z-[1100] flex items-center justify-center bg-[#111111]/82 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(event) => event.stopPropagation()}
            className="relative flex max-h-[90vh] max-w-[min(92vw,760px)] flex-col overflow-hidden rounded-2xl border border-[#E5E5E3]/25 bg-[#FFFFFF] shadow-2xl"
          >
            <div className="flex items-center justify-between gap-3 border-b border-white/10 bg-[#111111] px-4 py-2.5 text-[#FFFFFF]">
              <p className="truncate text-[12px] font-medium text-[#FFFFFF]">
                {caption || alt}
              </p>
              <button
                type="button"
                aria-label="Đóng xem ảnh"
                onClick={() => setLightboxOpen(false)}
                className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[#27272A] text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.7}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                >
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className="flex max-h-[calc(90vh-52px)] items-center justify-center overflow-auto bg-[#18181B] p-3">
              <img
                src={objectUrl}
                alt={alt}
                className="max-h-[78vh] w-auto max-w-full rounded-lg object-contain"
              />
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
