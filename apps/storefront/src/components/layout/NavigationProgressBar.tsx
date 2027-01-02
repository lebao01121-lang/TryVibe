'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useRef } from 'react';

const MAX_STALL_PROGRESS = 0.86;
const SAFETY_RESET_MS = 12_000;

function NavigationProgressBarInner() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const searchKey = searchParams?.toString() ?? '';

  const barRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef(false);
  const progressRef = useRef(0);
  const rafIdRef = useRef(0);
  const lastFrameRef = useRef(0);
  const hideTimerRef = useRef<number | null>(null);
  const resetTimerRef = useRef<number | null>(null);
  const safetyTimerRef = useRef<number | null>(null);

  const clearTimers = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    if (safetyTimerRef.current !== null) {
      window.clearTimeout(safetyTimerRef.current);
      safetyTimerRef.current = null;
    }
  }, []);

  const stopRaf = useCallback(() => {
    if (rafIdRef.current) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = 0;
    }
  }, []);

  const applyBarVisual = useCallback(
    (progress: number, visible: boolean, smoothTransform: boolean) => {
      const el = barRef.current;
      if (!el) return;
      el.style.transition = smoothTransform
        ? 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 200ms ease-out'
        : 'opacity 140ms ease-out';
      el.style.transform = `scaleX(${Math.max(0, Math.min(1, progress))})`;
      el.style.opacity = visible ? '1' : '0';
    },
    [],
  );

  const finishNavigation = useCallback(() => {
    if (!activeRef.current) return;
    activeRef.current = false;
    stopRaf();
    clearTimers();

    progressRef.current = 1;
    applyBarVisual(1, true, true);

    hideTimerRef.current = window.setTimeout(() => {
      applyBarVisual(1, false, true);
      resetTimerRef.current = window.setTimeout(() => {
        progressRef.current = 0;
        applyBarVisual(0, false, false);
      }, 220);
    }, 180);
  }, [applyBarVisual, clearTimers, stopRaf]);

  const startNavigation = useCallback(() => {
    clearTimers();
    stopRaf();

    activeRef.current = true;
    progressRef.current = 0.16;
    lastFrameRef.current = performance.now();
    applyBarVisual(0.16, true, false);

    const tick = (now: number) => {
      if (!activeRef.current) {
        rafIdRef.current = 0;
        return;
      }
      const dt = Math.min((now - lastFrameRef.current) / 1000, 0.08);
      lastFrameRef.current = now;

      const remaining = MAX_STALL_PROGRESS - progressRef.current;
      if (remaining > 0.004) {
        progressRef.current += remaining * Math.min(dt * 1.45, 0.12);
        applyBarVisual(progressRef.current, true, false);
        rafIdRef.current = window.requestAnimationFrame(tick);
      } else {
        rafIdRef.current = 0;
      }
    };

    rafIdRef.current = window.requestAnimationFrame(tick);

    safetyTimerRef.current = window.setTimeout(() => {
      finishNavigation();
    }, SAFETY_RESET_MS);
  }, [applyBarVisual, clearTimers, finishNavigation, stopRaf]);

  // Finish cleanly whenever the active route or query string settles
  useEffect(() => {
    finishNavigation();
  }, [pathname, searchKey, finishNavigation]);

  // Capture internal <a> clicks immediately for instant visual feedback
  useEffect(() => {
    const handleDocumentClick = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }

      const target = event.target;
      if (!(target instanceof Element)) return;

      const anchor = target.closest<HTMLAnchorElement>('a[href]');
      if (!anchor) return;

      const rawHref = anchor.getAttribute('href');
      if (!rawHref) return;

      const targetAttr = anchor.getAttribute('target');
      if (targetAttr && targetAttr !== '_self') return;
      if (anchor.hasAttribute('download')) return;

      const trimmedHref = rawHref.trim();
      if (
        trimmedHref.startsWith('#') ||
        trimmedHref.startsWith('mailto:') ||
        trimmedHref.startsWith('tel:') ||
        trimmedHref.startsWith('javascript:')
      ) {
        return;
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(anchor.href, window.location.href);
      } catch {
        return;
      }

      if (nextUrl.origin !== window.location.origin) return;

      const currentUrl = new URL(window.location.href);
      if (
        nextUrl.pathname === currentUrl.pathname &&
        nextUrl.search === currentUrl.search
      ) {
        return;
      }

      startNavigation();
    };

    document.addEventListener('click', handleDocumentClick, true);

    return () => {
      document.removeEventListener('click', handleDocumentClick, true);
      stopRaf();
      clearTimers();
    };
  }, [clearTimers, startNavigation, stopRaf]);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed top-0 right-0 left-0 z-[130] h-[2px] overflow-hidden"
    >
      <div
        ref={barRef}
        data-testid="navigation-progress-bar"
        className="h-full w-full origin-left bg-[#1C2024] will-change-transform"
        style={{
          transform: 'scaleX(0)',
          opacity: 0,
        }}
      />
    </div>
  );
}

export function NavigationProgressBar() {
  return (
    <Suspense fallback={null}>
      <NavigationProgressBarInner />
    </Suspense>
  );
}
