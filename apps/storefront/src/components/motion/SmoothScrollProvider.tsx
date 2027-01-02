'use client';

import { useGSAP } from '@gsap/react';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ReactLenis, useLenis, type LenisRef } from 'lenis/react';
import {
  acquireScrollLock,
  resetScrollLocks,
  setAutoTourActive,
  setIntroActive,
  setParticleRainActive,
  useMotionState,
} from '@atelier/motion-kit';
import { ensureGsapRegistered, gsap, ScrollTrigger } from '@/lib/gsap-setup';
import { useAdaptivePerformance } from '@/lib/performance/AdaptivePerformanceProvider';

function isVisiblyFixedDialog(el: HTMLElement): boolean {
  if (
    el.getAttribute('aria-hidden') === 'true' ||
    el.getClientRects().length === 0
  ) {
    return false;
  }
  const style = window.getComputedStyle(el);
  if (
    style.visibility === 'hidden' ||
    style.display === 'none' ||
    style.pointerEvents === 'none' ||
    style.opacity === '0'
  ) {
    return false;
  }
  if (style.position === 'fixed') return true;
  let anc = el.parentElement;
  while (anc && anc !== document.body && anc !== document.documentElement) {
    if (window.getComputedStyle(anc).position === 'fixed') return true;
    anc = anc.parentElement;
  }
  return false;
}

function shouldPreventLenisScroll(node: HTMLElement): boolean {
  if (
    !node ||
    typeof window === 'undefined' ||
    node === document.body ||
    node === document.documentElement
  ) {
    return false;
  }
  if (
    node.closest('[data-lenis-prevent]') ||
    node.closest('[role="dialog"][aria-modal="true"]')
  ) {
    return true;
  }
  let el: HTMLElement | null = node;
  while (el && el !== document.body && el !== document.documentElement) {
    const { overflowY } = window.getComputedStyle(el);
    if (
      (overflowY === 'auto' || overflowY === 'scroll') &&
      el.scrollHeight > el.clientHeight + 1
    ) {
      return true;
    }
    el = el.parentElement;
  }
  return false;
}

function NativeScrollSync() {
  const pathname = usePathname();

  useEffect(() => {
    ensureGsapRegistered();
    ScrollTrigger.config({ ignoreMobileResize: true });
  }, []);

  useEffect(() => {
    ensureGsapRegistered();
    resetScrollLocks();
    setIntroActive(false);
    setAutoTourActive(false);
    setParticleRainActive(false);

    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.remove('is-loading', 'is-auto');
    }

    if (typeof window !== 'undefined') {
      window.scrollTo(0, 0);
    }

    const rafId = window.requestAnimationFrame(() => {
      if (ScrollTrigger.getAll().length > 0) {
        ScrollTrigger.refresh();
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [pathname]);

  return null;
}

function LenisScrollSync() {
  const pathname = usePathname();
  const { introActive, scrollLockCount, reducedMotion } = useMotionState();

  const lenis = useLenis(() => {
    ScrollTrigger.update();
  });

  useEffect(() => {
    ensureGsapRegistered();
    if (!lenis) return;

    if (introActive || scrollLockCount > 0) {
      lenis.stop();
    } else {
      lenis.start();
      if (ScrollTrigger.getAll().length > 0) {
        ScrollTrigger.refresh();
      }
    }
  }, [lenis, introActive, scrollLockCount, reducedMotion]);

  useEffect(() => {
    ensureGsapRegistered();
    resetScrollLocks();
    setIntroActive(false);
    setAutoTourActive(false);
    setParticleRainActive(false);

    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.remove('is-loading', 'is-auto');
    }

    lenis?.start();
    lenis?.scrollTo(0, { immediate: true });
    if (typeof window !== 'undefined') {
      window.scrollTo(0, 0);
    }

    const rafId = window.requestAnimationFrame(() => {
      if (ScrollTrigger.getAll().length > 0) {
        ScrollTrigger.refresh();
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [pathname, lenis]);

  return null;
}

function LenisDesktopBridge() {
  const lenisRef = useRef<LenisRef | null>(null);

  useGSAP(() => {
    ensureGsapRegistered();
    ScrollTrigger.config({ ignoreMobileResize: true });

    const update = (time: number) => {
      lenisRef.current?.lenis?.raf(time * 1000);
    };

    gsap.ticker.add(update);
    gsap.ticker.lagSmoothing(0);

    return () => {
      gsap.ticker.remove(update);
    };
  }, []);

  return (
    <ReactLenis
      root
      ref={lenisRef}
      options={{
        autoRaf: false,
        duration: 1.15,
        wheelMultiplier: 0.9,
        smoothWheel: true,
        prevent: shouldPreventLenisScroll,
      }}
    >
      <LenisScrollSync />
    </ReactLenis>
  );
}

export interface SmoothScrollProviderProps {
  children: ReactNode;
}

export function SmoothScrollProvider({ children }: SmoothScrollProviderProps) {
  const pathname = usePathname();
  const { reducedMotion } = useMotionState();
  const { tier, isLowPower } = useAdaptivePerformance();
  const [mounted, setMounted] = useState(false);
  const [isCoarsePointer, setIsCoarsePointer] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || !document.body) return undefined;

    let releaseLease: (() => void) | null = null;

    const syncDialogScrollLock = () => {
      const hasOpenFixedDialog = Array.from(
        document.querySelectorAll<HTMLElement>(
          '[role="dialog"][aria-modal="true"]',
        ),
      ).some(isVisiblyFixedDialog);

      if (hasOpenFixedDialog && !releaseLease) {
        releaseLease = acquireScrollLock();
      } else if (!hasOpenFixedDialog && releaseLease) {
        releaseLease();
        releaseLease = null;
      }
    };

    syncDialogScrollLock();

    const observer = new MutationObserver(syncDialogScrollLock);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'role',
        'aria-modal',
        'aria-hidden',
        'class',
        'hidden',
        'style',
      ],
    });
    window.addEventListener('resize', syncDialogScrollLock);

    return () => {
      observer.disconnect();
      window.removeEventListener('resize', syncDialogScrollLock);
      if (releaseLease) {
        releaseLease();
        releaseLease = null;
      }
    };
  }, [pathname]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    ensureGsapRegistered();
    ScrollTrigger.config({ ignoreMobileResize: true });

    const coarseMq = window.matchMedia('(pointer: coarse)');
    setIsCoarsePointer(coarseMq.matches);
    setMounted(true);

    const onCoarseChange = (event: MediaQueryListEvent) => {
      setIsCoarsePointer(event.matches);
    };
    coarseMq.addEventListener?.('change', onCoarseChange);
    return () => {
      coarseMq.removeEventListener?.('change', onCoarseChange);
    };
  }, []);

  // Zero-Jank Fast Path: bypass ReactLenis & gsap.ticker RAF loop on LOW tier,
  // reduced-motion, or touch/coarse-pointer devices. Sibling mounting keeps {children}
  // mounted without remounting the app tree when toggling performance tiers.
  const shouldUseLenis =
    mounted &&
    tier !== 'LOW' &&
    !isLowPower &&
    !reducedMotion &&
    !isCoarsePointer;

  return (
    <>
      {shouldUseLenis ? <LenisDesktopBridge /> : <NativeScrollSync />}
      {children}
    </>
  );
}
