'use client';

import { useEffect, useState } from 'react';
import { adminFetchBlob } from '@/lib/api-client';
import { hasControlChars } from '@/lib/admin-format';

export type AdminAttachmentViewLevel =
  | 'FULL_UNREDACTED'
  | 'PARTIAL_STAFF_REDACTED'
  | 'LEGACY_REDACTED_ONLY';

export interface AdminPrivateAttachmentImageProps {
  sessionId: string;
  attachmentId: string;
  imageUrl?: string | null;
  redactedUrl?: string | null;
  originalImageUrl?: string | null;
  originalPrivateObjectKey?: string | null;
  originalPrivateBucket?: string | null;
  hasOriginalProof?: boolean;
  viewLevel?: AdminAttachmentViewLevel | null;
  isSuperAdmin?: boolean;
  isSensitiveIdCard?: boolean;
  alt: string;
  caption?: string;
  redactedBoxCount?: number;
  piiRedacted?: boolean;
  detectedRotationDeg?: number | null;
  thumbnailClassName?: string;
  darkMode?: boolean;
  shredded?: boolean;
}

/**
 * Strictly accepts ONLY relative `/api/v1/admin/` paths and rejects
 * `http(s)://`, `//`, `\\`, `%5c`, control chars, and path traversal escaping
 * `/api/v1/admin/` so admin JWT/CSRF credentials can never be sent cross-origin.
 */
export function sanitizeAdminPrivateAttachmentPath(
  raw?: string | null,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (hasControlChars(trimmed)) return null;
  if (
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /%5c/i.test(trimmed)
  ) {
    return null;
  }
  if (!trimmed.startsWith('/api/v1/admin/')) {
    return null;
  }
  try {
    const parsed = new URL(trimmed, 'http://localhost');
    if (
      parsed.origin !== 'http://localhost' ||
      !parsed.pathname.startsWith('/api/v1/admin/')
    ) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

export function resolveAdminAttachmentStreamTarget(params: {
  sessionId: string;
  attachmentId: string;
  imageUrl?: string | null;
  redactedUrl?: string | null;
  originalImageUrl?: string | null;
  originalPrivateObjectKey?: string | null;
  originalPrivateBucket?: string | null;
  hasOriginalProof?: boolean;
  viewLevel?: AdminAttachmentViewLevel | null;
  isSuperAdmin?: boolean;
  isSensitiveIdCard?: boolean;
  shredded?: boolean;
}): {
  primaryPath: string | null;
  fallbackRedactedPath: string | null;
  isUnredactedAdminView: boolean;
  isLegacyRedactedOnly: boolean;
} {
  const hasExplicitNullMedia =
    params.imageUrl === null &&
    (params.redactedUrl === undefined || params.redactedUrl === null);
  if (params.shredded || hasExplicitNullMedia) {
    return {
      primaryPath: null,
      fallbackRedactedPath: null,
      isUnredactedAdminView: false,
      isLegacyRedactedOnly: false,
    };
  }

  const redactedDefaultPath = `/api/v1/admin/chatbot/sessions/${encodeURIComponent(
    params.sessionId,
  )}/attachments/${encodeURIComponent(params.attachmentId)}/image`;

  const normalizeAdminUrl = sanitizeAdminPrivateAttachmentPath;

  const normalizedExplicitRedacted = normalizeAdminUrl(params.redactedUrl);
  const normalizedImageUrl = normalizeAdminUrl(params.imageUrl);
  const safeRedactedCandidate =
    (normalizedExplicitRedacted &&
    !normalizedExplicitRedacted.endsWith('/original-image')
      ? normalizedExplicitRedacted
      : null) ??
    (normalizedImageUrl && !normalizedImageUrl.endsWith('/original-image')
      ? normalizedImageUrl
      : null) ??
    redactedDefaultPath;
  const isLegacyRedactedOnly = params.viewLevel === 'LEGACY_REDACTED_ONLY';
  const hasPrivateDocumentObject = Boolean(
    typeof params.originalPrivateObjectKey === 'string' &&
      params.originalPrivateObjectKey.trim().length > 0,
  );

  const canUseUnredactedOriginal =
    Boolean(params.isSuperAdmin) &&
    !params.isSensitiveIdCard &&
    !isLegacyRedactedOnly &&
    Boolean(
      params.viewLevel === 'FULL_UNREDACTED' ||
        params.hasOriginalProof ||
        hasPrivateDocumentObject ||
        normalizeAdminUrl(params.originalImageUrl) ||
        normalizedImageUrl?.endsWith('/original-image'),
    );

  if (canUseUnredactedOriginal) {
    const originalStreamPath =
      normalizeAdminUrl(params.originalImageUrl) ??
      (normalizedImageUrl?.endsWith('/original-image')
        ? normalizedImageUrl
        : `/api/v1/admin/chatbot/sessions/${encodeURIComponent(
            params.sessionId,
          )}/attachments/${encodeURIComponent(params.attachmentId)}/original-image`);
    return {
      primaryPath: originalStreamPath,
      fallbackRedactedPath: safeRedactedCandidate,
      isUnredactedAdminView: true,
      isLegacyRedactedOnly: false,
    };
  }

  return {
    primaryPath: safeRedactedCandidate,
    fallbackRedactedPath: null,
    isUnredactedAdminView: false,
    isLegacyRedactedOnly: Boolean(params.isSuperAdmin && isLegacyRedactedOnly),
  };
}

export function AdminPrivateAttachmentImage({
  sessionId,
  attachmentId,
  imageUrl,
  redactedUrl = null,
  originalImageUrl = null,
  originalPrivateObjectKey = null,
  originalPrivateBucket = null,
  hasOriginalProof = false,
  viewLevel = null,
  isSuperAdmin = false,
  isSensitiveIdCard = false,
  alt,
  caption,
  redactedBoxCount = 0,
  piiRedacted = false,
  detectedRotationDeg = null,
  thumbnailClassName = 'h-16 w-16',
  darkMode = false,
  shredded = false,
}: AdminPrivateAttachmentImageProps) {
  const resolved = resolveAdminAttachmentStreamTarget({
    sessionId,
    attachmentId,
    imageUrl,
    redactedUrl,
    originalImageUrl,
    originalPrivateObjectKey,
    originalPrivateBucket,
    hasOriginalProof,
    viewLevel,
    isSuperAdmin,
    isSensitiveIdCard,
    shredded,
  });

  const targetPath = resolved.primaryPath;
  const fallbackPath = resolved.fallbackRedactedPath;
  const isShredded = targetPath === null;

  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [fellBackToRedacted, setFellBackToRedacted] = useState(false);
  const [loading, setLoading] = useState(!isShredded);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [zoomedFullRes, setZoomedFullRes] = useState(false);

  const effectiveUnredactedView =
    resolved.isUnredactedAdminView && !fellBackToRedacted;
  const showLockIcon =
    !effectiveUnredactedView &&
    (piiRedacted || redactedBoxCount > 0 || !isSuperAdmin || isSensitiveIdCard);

  useEffect(() => {
    if (!targetPath) {
      setObjectUrl(null);
      setFellBackToRedacted(false);
      setErrorText(null);
      setLoading(false);
      setLightboxOpen(false);
      return undefined;
    }

    let active = true;
    let createdUrl: string | null = null;
    const controller = new AbortController();

    setLoading(true);
    setErrorText(null);
    setFellBackToRedacted(false);

    void (async () => {
      const safeTargetPath = sanitizeAdminPrivateAttachmentPath(targetPath);
      if (!safeTargetPath) {
        if (active) {
          setObjectUrl(null);
          setErrorText('Đường dẫn ảnh bảo mật không hợp lệ');
          setLoading(false);
        }
        return;
      }

      let res = await adminFetchBlob(safeTargetPath, {
        headers: {
          Accept: 'image/webp, image/png, image/jpeg, image/*, */*',
        },
        signal: controller.signal,
      });

      let usedFallback = false;
      const safeFallbackPath = sanitizeAdminPrivateAttachmentPath(fallbackPath);
      if (
        !res.ok &&
        res.status === 404 &&
        safeFallbackPath &&
        safeFallbackPath !== safeTargetPath &&
        !controller.signal.aborted
      ) {
        const fbRes = await adminFetchBlob(safeFallbackPath, {
          headers: {
            Accept: 'image/png, image/jpeg, image/webp, image/*, */*',
          },
          signal: controller.signal,
        });
        if (fbRes.ok) {
          res = fbRes;
          usedFallback = true;
        }
      }

      if (!active) return;

      if (res.ok && res.data && res.data.size > 0) {
        createdUrl = URL.createObjectURL(res.data);
        setObjectUrl(createdUrl);
        setFellBackToRedacted(usedFallback);
        setErrorText(null);
      } else {
        setObjectUrl(null);
        setErrorText(
          res.status === 404
            ? 'Ảnh đã xóa / không tồn tại'
            : res.error?.message || 'Không thể tải ảnh bảo mật',
        );
      }
      setLoading(false);
    })();

    return () => {
      active = false;
      controller.abort();
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [targetPath, fallbackPath, reloadNonce]);

  useEffect(() => {
    if (!lightboxOpen) {
      setZoomedFullRes(false);
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setLightboxOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxOpen]);

  if (isShredded) {
    return (
      <div
        role="status"
        data-testid={`private-attachment-shredded-${attachmentId}`}
        title="Ảnh chứng từ đã được tự động xóa an toàn khỏi kho lưu trữ riêng tư"
        className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-2 text-[10px] font-medium leading-tight ${
          darkMode
            ? 'border-white/10 bg-[#17181C] text-[#A1A1AA]'
            : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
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
        <span className="whitespace-nowrap">Tự động xóa an toàn</span>
      </div>
    );
  }

  if (loading) {
    return (
      <div
        aria-busy="true"
        data-testid={`private-attachment-loading-${attachmentId}`}
        className={`flex shrink-0 animate-pulse items-center justify-center rounded-xl border text-[10px] ${thumbnailClassName} ${
          darkMode
            ? 'border-white/10 bg-[#17181C] text-[#A1A1AA]'
            : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
        }`}
      >
        Đang tải…
      </div>
    );
  }

  if (errorText || !objectUrl) {
    return (
      <div
        data-testid={`private-attachment-error-${attachmentId}`}
        title={errorText ?? 'Không tải được ảnh'}
        className={`flex shrink-0 flex-col items-center justify-center gap-1 rounded-xl border p-1.5 text-center text-[9.5px] ${thumbnailClassName} ${
          darkMode
            ? 'border-rose-400/35 bg-rose-950/40 text-rose-200'
            : 'border-rose-400/40 bg-rose-50 text-rose-800'
        }`}
      >
        <span className="line-clamp-2 leading-tight">
          {errorText ?? 'Lỗi tải ảnh'}
        </span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setReloadNonce((n) => n + 1);
          }}
          className="underline hover:opacity-80"
        >
          Thử lại
        </button>
      </div>
    );
  }

  return (
    <>
      <button
        type="button"
        data-testid={`private-attachment-thumb-${attachmentId}`}
        onClick={(e) => {
          e.stopPropagation();
          setLightboxOpen(true);
        }}
        title={
          effectiveUnredactedView
            ? 'Nhấn để phóng to chứng từ gốc sắc nét (Quyền Admin)'
            : 'Nhấn để phóng to ảnh chứng từ (Đã che một phần PII)'
        }
        className={`group relative shrink-0 overflow-hidden rounded-xl border border-[var(--adm-border-strong)] bg-black/5 transition-transform hover:scale-[1.02] focus:outline-none focus:ring-2 focus:ring-[var(--adm-text)] ${thumbnailClassName}`}
      >
        <img
          src={objectUrl}
          alt={alt}
          className="h-full w-full object-cover"
        />
        {effectiveUnredactedView ? (
          <span
            aria-label="Hiển thị đầy đủ bản gốc sắc nét (Quyền Admin)"
            data-testid={`private-attachment-unredacted-indicator-${attachmentId}`}
            className="pointer-events-none absolute top-1 left-1 rounded-full bg-emerald-950/90 px-1.5 py-0.5 font-mono text-[8px] font-bold leading-none text-emerald-200"
          >
            👁️ Gốc
          </span>
        ) : showLockIcon ? (
          <span
            aria-label="Đã tự động che thông tin nhạy cảm"
            data-testid={`private-attachment-lock-indicator-${attachmentId}`}
          className="pointer-events-none absolute top-1 left-1 rounded-full bg-black/85 px-1 py-0.5 text-[8.5px] leading-none text-[#F4F4F5]"
          >
            🔒
          </span>
        ) : null}
          <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-black/75 px-1 py-0.5 text-center font-mono text-[8.5px] font-semibold text-[#F4F4F5] opacity-90 transition-opacity group-hover:opacity-100">
          Phóng to
        </span>
      </button>

      {lightboxOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={alt}
          data-testid={`private-attachment-lightbox-${attachmentId}`}
          onClick={(e) => {
            e.stopPropagation();
            setLightboxOpen(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className={`max-h-[94vh] w-full max-w-4xl overflow-hidden rounded-3xl border shadow-2xl ${
              darkMode
                ? 'border-white/20 bg-[#17181C] text-[#F4F4F5]'
                : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)]'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] px-5 py-3.5">
              <div className="min-w-0">
                <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                  {effectiveUnredactedView
                    ? 'CHỨNG TỪ GỐC ĐẦY ĐỦ · QUYỀN QUẢN TRỊ CAO NHẤT (ĐÃ LƯU NHẬT KÝ)'
                    : 'CHỨNG TỪ BẢO MẬT · ĐÃ CHE MỘT PHẦN PII (CHẾ ĐỘ CSKH)'}
                </p>
                <h3 className="truncate text-sm font-semibold">{alt}</h3>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {effectiveUnredactedView ? (
                  <span className="whitespace-nowrap rounded-full border border-emerald-500/45 bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                    👁️ Hiển thị đầy đủ (Quyền Admin) · CSKH đã che SĐT, Địa chỉ
                  </span>
                ) : resolved.isLegacyRedactedOnly || fellBackToRedacted ? (
                    <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 text-[10px] font-medium text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
                    Ảnh từ phiên bản cũ
                  </span>
                ) : (
                  <span className="whitespace-nowrap rounded-full border border-amber-500/45 bg-amber-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-200 tabular-nums">
                    🔒 Đã che một phần PII (Chế độ CSKH)
                    {redactedBoxCount > 0 ? ` (${redactedBoxCount} vùng)` : ''}
                  </span>
                )}
                {typeof detectedRotationDeg === 'number' &&
                detectedRotationDeg !== 0 ? (
                    <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
                    ↻ Hiệu chỉnh {detectedRotationDeg}°
                  </span>
                ) : null}
                <button
                  type="button"
                  data-testid={`private-attachment-lightbox-zoom-${attachmentId}`}
                  onClick={() => setZoomedFullRes((z) => !z)}
                  className="whitespace-nowrap shrink-0 rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-xs font-medium hover:bg-[var(--adm-surface-subtle)]"
                >
                  {zoomedFullRes ? 'Thu vừa khung' : '🔍 Phóng to 100%'}
                </button>
                <button
                  type="button"
                  data-testid={`private-attachment-lightbox-close-${attachmentId}`}
                  onClick={() => setLightboxOpen(false)}
                  className="whitespace-nowrap shrink-0 rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-xs font-medium hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
                >
                  Đóng (Esc)
                </button>
              </div>
            </div>

            <div className="flex max-h-[76vh] items-center justify-center overflow-auto bg-black/90 p-4">
              <img
                src={objectUrl}
                alt={alt}
                onClick={() => setZoomedFullRes((z) => !z)}
                className={
                  zoomedFullRes
                    ? 'max-w-none cursor-zoom-out rounded-lg'
                    : 'max-h-[70vh] max-w-full cursor-zoom-in rounded-lg object-contain'
                }
              />
            </div>

            {caption ? (
              <div className="border-t border-[var(--adm-border)] px-5 py-2.5 text-xs opacity-85">
                {caption}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
