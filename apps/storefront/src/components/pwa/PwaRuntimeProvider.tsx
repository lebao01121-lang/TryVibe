'use client';

import { useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import {
  getRuntimePlatform,
  isNativeCapacitorApp,
  registerNativeDeepLinkListener,
} from '@/lib/native-bridge';

const STOREFRONT_STATIC_CACHE_PREFIX = 'tryvibe-sf-static-';

function isLocalDevHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    normalized.endsWith('.localhost')
  );
}

function unregisterDevServiceWorkersAndPurgeCaches(): void {
  if (typeof window === 'undefined') {
    return;
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .getRegistrations()
      .then((regs) => Promise.all(regs.map((r) => r.unregister())))
      .catch(() => undefined);
  }
  if ('caches' in window) {
    window.caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(STOREFRONT_STATIC_CACHE_PREFIX))
            .map((key) => window.caches.delete(key)),
        ),
      )
      .catch(() => undefined);
  }
}

export interface PwaRuntimeProviderProps {
  children?: ReactNode;
}

export function PwaRuntimeProvider({ children }: PwaRuntimeProviderProps) {
  const router = useRouter();

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return undefined;
    }

    const platform = getRuntimePlatform();
    document.documentElement.dataset.platform = platform;

    const nativeApp = isNativeCapacitorApp();
    let cleanupLoadListener: (() => void) | null = null;

    // Register Service Worker on production HTTPS web only (never inside Capacitor or local dev)
    if (!nativeApp && 'serviceWorker' in navigator) {
      const isLocalDev =
        process.env.NODE_ENV !== 'production' ||
        isLocalDevHostname(window.location.hostname);

      if (isLocalDev) {
        unregisterDevServiceWorkersAndPurgeCaches();
      } else if (window.isSecureContext) {
        const registerServiceWorker = () => {
          navigator.serviceWorker
            .register('/sw.js', { scope: '/', updateViaCache: 'none' })
            .catch(() => undefined);
        };

        if (document.readyState === 'complete') {
          registerServiceWorker();
        } else {
          window.addEventListener('load', registerServiceWorker, {
            once: true,
          });
          cleanupLoadListener = () => {
            window.removeEventListener('load', registerServiceWorker);
          };
        }
      }
    }

    const unregisterDeepLink = registerNativeDeepLinkListener((safePath) => {
      router.push(safePath);
    });

    return () => {
      cleanupLoadListener?.();
      unregisterDeepLink();
    };
  }, [router]);

  return <>{children}</>;
}
