'use client';

import { useEffect } from 'react';

const ADMIN_STATIC_CACHE_PREFIX = 'tryvibe-admin-static-';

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

function shouldDisableServiceWorkerForLocalDev(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  return (
    process.env.NODE_ENV !== 'production' ||
    isLocalDevHostname(window.location.hostname)
  );
}

function isServiceWorkerOriginEligible(): boolean {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return false;
  }
  return window.location.protocol === 'https:';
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
            .filter((key) => key.startsWith(ADMIN_STATIC_CACHE_PREFIX))
            .map((key) => window.caches.delete(key)),
        ),
      )
      .catch(() => undefined);
  }
}

/**
 * Registers the strict static-only Admin Portal Service Worker (`/sw.js`) in production HTTPS.
 * In local dev / localhost, actively unregisters stale Service Workers and clears
 * `tryvibe-admin-static-*` caches so Turbopack/Next.js dev chunks are never frozen.
 */
export function AdminPwaRegister() {
  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }

    if (shouldDisableServiceWorkerForLocalDev()) {
      unregisterDevServiceWorkersAndPurgeCaches();
      return;
    }

    if (!isServiceWorkerOriginEligible()) {
      return;
    }

    let cancelled = false;
    const register = () => {
      if (cancelled) {
        return;
      }
      navigator.serviceWorker
        .register('/sw.js', { scope: '/', updateViaCache: 'none' })
        .catch(() => undefined);
    };

    if (document.readyState === 'complete') {
      register();
    } else {
      window.addEventListener('load', register, { once: true });
    }

    return () => {
      cancelled = true;
      window.removeEventListener('load', register);
    };
  }, []);

  return null;
}
