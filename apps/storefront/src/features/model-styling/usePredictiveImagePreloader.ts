'use client';

import { useCallback, useEffect, useRef } from 'react';

const MAX_CONCURRENT_IMAGE_PRELOADS = 2;
const HOVER_PRELOAD_DELAY_MS = 125;

interface QueuedPreloadTask {
  url: string;
  resolve: (image: HTMLImageElement | null) => void;
}

const decodedImagePromiseCache = new Map<
  string,
  Promise<HTMLImageElement | null>
>();
const pendingPreloadQueue: QueuedPreloadTask[] = [];
let activePreloadCount = 0;

function normalizePreloadUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function drainPreloadQueue(): void {
  while (
    activePreloadCount < MAX_CONCURRENT_IMAGE_PRELOADS &&
    pendingPreloadQueue.length > 0
  ) {
    const task = pendingPreloadQueue.shift();
    if (!task) break;
    activePreloadCount += 1;
    executeImagePreload(task);
  }
}

function executeImagePreload(task: QueuedPreloadTask): void {
  const { url, resolve } = task;
  let settled = false;

  const finalize = (
    image: HTMLImageElement | null,
    evictFromCache: boolean,
  ) => {
    if (settled) return;
    settled = true;
    if (evictFromCache) {
      decodedImagePromiseCache.delete(url);
    }
    activePreloadCount = Math.max(0, activePreloadCount - 1);
    resolve(image);
    drainPreloadQueue();
  };

  try {
    const img = new Image();
    img.decoding = 'async';

    const decodeAndResolve = () => {
      if (typeof img.decode === 'function') {
        try {
          const decodeResult = img.decode();
          if (decodeResult && typeof decodeResult.then === 'function') {
            void decodeResult.then(
              () => finalize(img, false),
              () => finalize(img, false),
            );
            return;
          }
        } catch {
          // Fallback to onload image when decode() throws synchronously
        }
      }
      finalize(img, false);
    };

    img.onload = () => {
      decodeAndResolve();
    };
    img.onerror = () => {
      finalize(null, true);
    };
    img.src = url;

    if (img.complete && img.naturalWidth > 0) {
      decodeAndResolve();
    }
  } catch {
    finalize(null, true);
  }
}

/**
 * Predictive background image preloader with module-level decoded cache and
 * a FIFO queue capped at 2 concurrent requests. Safe on SSR and never rejects.
 */
export function preloadImageUrl(
  url: string | null | undefined,
): Promise<HTMLImageElement | null> {
  const normalizedUrl = normalizePreloadUrl(url);
  if (!normalizedUrl) {
    return Promise.resolve(null);
  }
  if (typeof window === 'undefined' || typeof Image === 'undefined') {
    return Promise.resolve(null);
  }

  const cached = decodedImagePromiseCache.get(normalizedUrl);
  if (cached) {
    return cached;
  }

  const loadPromise = new Promise<HTMLImageElement | null>((resolve) => {
    pendingPreloadQueue.push({ url: normalizedUrl, resolve });
    drainPreloadQueue();
  });

  decodedImagePromiseCache.set(normalizedUrl, loadPromise);
  return loadPromise;
}

/**
 * Clears the module-level preload cache (primarily intended for deterministic tests).
 */
export function clearPredictiveImagePreloadCache(): void {
  decodedImagePromiseCache.clear();
  pendingPreloadQueue.length = 0;
  activePreloadCount = 0;
}

export interface UsePredictiveImagePreloaderResult {
  preloadImageUrl: (
    url: string | null | undefined,
  ) => Promise<HTMLImageElement | null>;
  scheduleHoverPreload: (url: string | null | undefined) => void;
  cancelHoverPreload: () => void;
}

/**
 * React hook wrapping `preloadImageUrl` with a 125ms hover intent debounce
 * (`> 120ms`) and automatic timer cleanup on cancel or unmount.
 */
export function usePredictiveImagePreloader(): UsePredictiveImagePreloaderResult {
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelHoverPreload = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const scheduleHoverPreload = useCallback(
    (url: string | null | undefined) => {
      cancelHoverPreload();
      const normalizedUrl = normalizePreloadUrl(url);
      if (!normalizedUrl) return;
      hoverTimerRef.current = setTimeout(() => {
        hoverTimerRef.current = null;
        void preloadImageUrl(normalizedUrl);
      }, HOVER_PRELOAD_DELAY_MS);
    },
    [cancelHoverPreload],
  );

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
    };
  }, []);

  return {
    preloadImageUrl,
    scheduleHoverPreload,
    cancelHoverPreload,
  };
}
