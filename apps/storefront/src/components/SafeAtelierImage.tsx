'use client';

import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_CAMPAIGN_FALLBACK_WEBP,
  DEFAULT_PRODUCT_FALLBACK_WEBP,
  resolveSafeAtelierMediaSrc,
} from '@/features/home/dual-zone-showcase-state';
import { rewriteLocalMinioUrl } from '@/lib/media-url';

export {
  DEFAULT_CAMPAIGN_FALLBACK_WEBP,
  DEFAULT_PRODUCT_FALLBACK_WEBP,
  resolveSafeAtelierMediaSrc,
};

export type SafeAtelierImageStatus = 'LOADING' | 'LOADED' | 'ERROR';

export interface SafeAtelierImageProps {
  src?: string | null;
  alt: string;
  fallbackSrc?: string;
  fallbackKind?: 'campaign' | 'product';
  width?: number;
  height?: number;
  fetchPriority?: 'high' | 'low' | 'auto';
  loading?: 'eager' | 'lazy';
  decoding?: 'async' | 'sync' | 'auto';
  className?: string;
  imgClassName?: string;
  fallbackLabel?: string;
  fallbackVariant?: 'model' | 'garment' | 'preset' | 'square';
  priority?: boolean;
  sizes?: string;
  draggable?: boolean;
  hideOnError?: boolean;
  onLoadStatusChange?: (status: SafeAtelierImageStatus) => void;
  testId?: string;
  'data-testid'?: string;
}

interface ImageLoadState {
  src: string;
  status: SafeAtelierImageStatus;
}

function AtelierFallbackGlyph({
  variant,
  fallbackLabel,
}: {
  variant: NonNullable<SafeAtelierImageProps['fallbackVariant']>;
  fallbackLabel?: string;
}) {
  if (variant === 'square') {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-0.5 px-1 text-center">
        <span className="font-editorial text-[13px] font-medium tracking-[0.14em] text-[#FFFFFF]/85">
          T&amp;V
        </span>
        {fallbackLabel ? (
          <span className="max-w-full truncate text-[8.5px] tracking-[0.08em] uppercase text-[#E5E5E5]/60">
            {fallbackLabel}
          </span>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-3 py-4 text-center">
      {variant === 'model' ? (
        <svg
          width="54"
          height="108"
          viewBox="0 0 64 128"
          fill="none"
          aria-hidden="true"
          className="text-[#E5E5E5]/38"
        >
          <circle cx="32" cy="16" r="8.5" stroke="currentColor" strokeWidth="1.2" />
          <path
            d="M21 31c3-3 7-4 11-4s8 1 11 4l5 12-5 15-3 56h-6l-2-36-2 36h-6l-3-56-5-15 5-12Z"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
          <ellipse
            cx="32"
            cy="118"
            rx="22"
            ry="4.5"
            stroke="currentColor"
            strokeOpacity="0.45"
            strokeWidth="1"
          />
        </svg>
      ) : variant === 'garment' ? (
        <svg
          width="40"
          height="40"
          viewBox="0 0 48 48"
          fill="none"
          aria-hidden="true"
          className="text-[#E5E5E5]/45"
        >
          <path
            d="M24 10a3.5 3.5 0 1 1 3.5 3.5c0 1.4-1.2 2.2-3.5 3.2v1.8"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <path
            d="M24 18.5 7.5 29.5c-1.1.7-.6 2.5.7 2.5h31.6c1.3 0 1.8-1.8.7-2.5L24 18.5Z"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
          <path
            d="M15 32v7h18v-7"
            stroke="currentColor"
            strokeOpacity="0.5"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
        </svg>
      ) : (
        <svg
          width="42"
          height="46"
          viewBox="0 0 48 54"
          fill="none"
          aria-hidden="true"
          className="text-[#E5E5E5]/45"
        >
          <path
            d="M8 48V22a16 16 0 0 1 32 0v26H8Z"
            stroke="currentColor"
            strokeWidth="1.3"
          />
          <path
            d="M15 48V24a9 9 0 0 1 18 0v24"
            stroke="currentColor"
            strokeOpacity="0.45"
            strokeWidth="1"
          />
        </svg>
      )}

      <div className="flex max-w-full flex-col items-center gap-0.5">
        <span className="font-editorial text-xs font-medium tracking-[0.24em] text-[#FFFFFF]/80">
          T&amp;V
        </span>
        {fallbackLabel ? (
          <span className="max-w-full truncate text-[10px] tracking-[0.12em] uppercase text-[#E5E5E5]/65">
            {fallbackLabel}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function StudioSafeAtelierImage({
  src,
  alt,
  className = '',
  imgClassName = 'h-full w-full object-cover',
  fallbackLabel,
  fallbackVariant = 'garment',
  priority = false,
  loading = 'lazy',
  sizes,
  draggable = false,
  hideOnError = false,
  onLoadStatusChange,
  resolvedTestId,
}: SafeAtelierImageProps & { resolvedTestId?: string }) {
  const normalizedSrc =
    typeof src === 'string' ? rewriteLocalMinioUrl(src.trim()) : '';
  const hasValidSrc = normalizedSrc.length > 0;

  const [loadState, setLoadState] = useState<ImageLoadState>(() => ({
    src: normalizedSrc,
    status: hasValidSrc ? 'LOADING' : 'ERROR',
  }));

  const imgRef = useRef<HTMLImageElement | null>(null);
  const onLoadStatusChangeRef = useRef(onLoadStatusChange);
  onLoadStatusChangeRef.current = onLoadStatusChange;

  const effectiveStatus: SafeAtelierImageStatus = !hasValidSrc
    ? 'ERROR'
    : loadState.src === normalizedSrc
      ? loadState.status
      : 'LOADING';

  useEffect(() => {
    if (!hasValidSrc) {
      setLoadState((prev) =>
        prev.src === '' && prev.status === 'ERROR'
          ? prev
          : { src: '', status: 'ERROR' },
      );
      return;
    }

    const imgEl = imgRef.current;
    if (imgEl && imgEl.complete) {
      if (imgEl.naturalWidth > 0) {
        setLoadState({ src: normalizedSrc, status: 'LOADED' });
        return;
      }
      if (imgEl.naturalWidth === 0 && imgEl.currentSrc) {
        setLoadState({ src: normalizedSrc, status: 'ERROR' });
        return;
      }
    }

    setLoadState((prev) =>
      prev.src === normalizedSrc && prev.status === 'LOADING'
        ? prev
        : { src: normalizedSrc, status: 'LOADING' },
    );
  }, [hasValidSrc, normalizedSrc]);

  const lastNotifiedRef = useRef<ImageLoadState | null>(null);
  useEffect(() => {
    const prev = lastNotifiedRef.current;
    if (prev && prev.src === normalizedSrc && prev.status === effectiveStatus) {
      return;
    }
    lastNotifiedRef.current = { src: normalizedSrc, status: effectiveStatus };
    onLoadStatusChangeRef.current?.(effectiveStatus);
  }, [normalizedSrc, effectiveStatus]);

  if (hideOnError && effectiveStatus === 'ERROR') {
    return null;
  }

  return (
    <div
      data-testid={resolvedTestId}
      data-img-status={effectiveStatus}
      className={`relative overflow-hidden select-none ${className}`.trim()}
    >
      {effectiveStatus === 'ERROR' ? (
        <div
          role="img"
          aria-label={alt || fallbackLabel || 'TryVibe Fashion Store'}
          className="absolute inset-0 flex h-full w-full items-center justify-center border border-[#FFFFFF]/12 bg-[radial-gradient(ellipse_at_50%_28%,#27272A_0%,#18181B_66%,#111214_100%)]"
        >
          <AtelierFallbackGlyph
            variant={fallbackVariant}
            fallbackLabel={fallbackLabel}
          />
        </div>
      ) : (
        <>
          {effectiveStatus === 'LOADING' ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-[1] animate-pulse bg-[linear-gradient(110deg,#111214_20%,#27272A_50%,#111214_80%)] motion-reduce:animate-none"
            />
          ) : null}

          <img
            key={normalizedSrc}
            ref={imgRef}
            src={normalizedSrc}
            alt={alt}
            sizes={sizes}
            loading={priority ? 'eager' : loading}
            fetchPriority={priority ? 'high' : undefined}
            decoding={priority ? 'sync' : 'async'}
            draggable={draggable}
            onLoad={(event) => {
              const ok = event.currentTarget.naturalWidth > 0;
              setLoadState({
                src: normalizedSrc,
                status: ok ? 'LOADED' : 'ERROR',
              });
            }}
            onError={() => {
              setLoadState({ src: normalizedSrc, status: 'ERROR' });
            }}
            className={`${imgClassName} block text-[0px] text-transparent transition-opacity duration-200 ease-out ${
              effectiveStatus === 'LOADED' ? 'opacity-100' : 'opacity-0'
            }`.trim()}
          />
        </>
      )}
    </div>
  );
}

function RetailSafeAtelierImage({
  src,
  fallbackSrc,
  fallbackKind = 'campaign',
  alt,
  width,
  height,
  fetchPriority,
  loading = 'lazy',
  decoding = 'async',
  className = '',
  resolvedTestId,
}: SafeAtelierImageProps & { resolvedTestId?: string }) {
  const defaultFallback =
    fallbackSrc ||
    (fallbackKind === 'product'
      ? DEFAULT_PRODUCT_FALLBACK_WEBP
      : DEFAULT_CAMPAIGN_FALLBACK_WEBP);

  const primaryResolved = resolveSafeAtelierMediaSrc(src, defaultFallback);
  const [activeSrc, setActiveSrc] = useState<string>(primaryResolved);
  const [exhausted, setExhausted] = useState<boolean>(false);

  useEffect(() => {
    setActiveSrc(resolveSafeAtelierMediaSrc(src, defaultFallback));
    setExhausted(false);
  }, [src, defaultFallback]);

  if (exhausted || !activeSrc) {
    return (
      <div
        role="img"
        aria-label={alt}
        data-testid={resolvedTestId}
        className={`flex items-center justify-center overflow-hidden bg-[#F4F4F4] text-[#666660] select-none ${className}`}
      >
        <span className="text-[11px] font-semibold uppercase tracking-[0.22em]">
          TRYVIBE
        </span>
      </div>
    );
  }

  return (
    <img
      src={activeSrc}
      alt=""
      aria-label={alt}
      width={width}
      height={height}
      fetchPriority={fetchPriority}
      loading={loading}
      decoding={decoding}
      data-testid={resolvedTestId}
      onError={() => {
        const cleanFallback = resolveSafeAtelierMediaSrc(
          defaultFallback,
          DEFAULT_CAMPAIGN_FALLBACK_WEBP,
        );
        if (activeSrc !== cleanFallback) {
          setActiveSrc(cleanFallback);
        } else {
          setExhausted(true);
        }
      }}
      className={className}
    />
  );
}

export function SafeAtelierImage(props: SafeAtelierImageProps) {
  const resolvedTestId = props['data-testid'] ?? props.testId;
  const isStudioMode =
    props.fallbackVariant !== undefined ||
    props.imgClassName !== undefined ||
    props.hideOnError !== undefined ||
    props.onLoadStatusChange !== undefined ||
    props.fallbackLabel !== undefined;

  if (isStudioMode) {
    return <StudioSafeAtelierImage {...props} resolvedTestId={resolvedTestId} />;
  }
  return <RetailSafeAtelierImage {...props} resolvedTestId={resolvedTestId} />;
}
