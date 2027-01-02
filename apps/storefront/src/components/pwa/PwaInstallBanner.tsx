'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import {
  isNativeCapacitorApp,
  triggerAtelierHaptic,
} from '@/lib/native-bridge';

const PWA_DISMISS_STORAGE_KEY = 'tryvibe_pwa_install_dismissed_at';
const PWA_DISMISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STUDIO_VIEWPORT_CHANGE_EVENT = 'tryvibe:studio-viewport-change';
const SUPPRESS_PWA_BANNER_ROUTES = [
  '/phoi-do',
  '/don-hang',
  '/tra-cuu-don-hang',
  '/thanh-toan',
  '/bien-lai',
  '/gio-hang',
  '/thu-do-ai',
  '/dang-nhap',
  '/dang-ky',
  '/quen-mat-khau',
  '/dat-lai-mat-khau',
  '/offline',
] as const;

interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{
    outcome: 'accepted' | 'dismissed';
    platform: string;
  }>;
  prompt: () => Promise<void>;
}

export interface PwaInstallBannerProps {
  hidden?: boolean;
}

function isRunningStandalone(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  if (isNativeCapacitorApp()) {
    return true;
  }
  const mediaStandalone = Boolean(
    window.matchMedia?.('(display-mode: standalone)')?.matches,
  );
  const navStandalone = Boolean(
    (window.navigator as Navigator & { standalone?: boolean })?.standalone,
  );
  return mediaStandalone || navStandalone;
}

function isIosSafariBrowser(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  const ua = navigator.userAgent || '';
  const isIosDevice =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!isIosDevice) {
    return false;
  }
  const isSafari =
    /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(ua);
  return isSafari;
}

function isRecentlyDismissed(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  try {
    const raw = window.localStorage.getItem(PWA_DISMISS_STORAGE_KEY);
    if (!raw) {
      return false;
    }
    const ts = Number.parseInt(raw, 10);
    if (!Number.isFinite(ts)) {
      return false;
    }
    return Date.now() - ts < PWA_DISMISS_TTL_MS;
  } catch {
    return false;
  }
}

export function PwaInstallBanner({ hidden = false }: PwaInstallBannerProps) {
  const pathname = usePathname();
  const [deferredPrompt, setDeferredPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);
  const [showIosHint, setShowIosHint] = useState(false);
  const [dismissed, setDismissed] = useState(true);
  const [standalone, setStandalone] = useState(true);
  const [isOutfitStudioActive, setIsOutfitStudioActive] = useState(false);
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }

    const standaloneNow = isRunningStandalone();
    setStandalone(standaloneNow);
    setDismissed(isRecentlyDismissed());

    if (!standaloneNow && isIosSafariBrowser()) {
      setShowIosHint(true);
    }

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      if (isRunningStandalone() || isRecentlyDismissed()) {
        return;
      }
      setDeferredPrompt(event as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setDeferredPrompt(null);
      setShowIosHint(false);
      setStandalone(true);
    };

    const mediaQuery = window.matchMedia?.('(display-mode: standalone)');
    const handleDisplayModeChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        setStandalone(true);
        setDeferredPrompt(null);
        setShowIosHint(false);
      }
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);
    mediaQuery?.addEventListener?.('change', handleDisplayModeChange);

    return () => {
      window.removeEventListener(
        'beforeinstallprompt',
        handleBeforeInstallPrompt,
      );
      window.removeEventListener('appinstalled', handleAppInstalled);
      mediaQuery?.removeEventListener?.('change', handleDisplayModeChange);
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return undefined;
    }

    const syncStudioActive = () => {
      setIsOutfitStudioActive(
        document.documentElement.dataset.studioActive === 'true',
      );
    };

    const handleStudioViewportChange = (event: Event) => {
      const detail = (
        event as CustomEvent<{ active?: boolean } | null>
      ).detail;
      if (typeof detail?.active === 'boolean') {
        setIsOutfitStudioActive(detail.active);
        return;
      }
      syncStudioActive();
    };

    syncStudioActive();
    window.addEventListener(
      STUDIO_VIEWPORT_CHANGE_EVENT,
      handleStudioViewportChange,
    );

    return () => {
      window.removeEventListener(
        STUDIO_VIEWPORT_CHANGE_EVENT,
        handleStudioViewportChange,
      );
    };
  }, [pathname]);

  const isSuppressedRoute = Boolean(
    pathname &&
      SUPPRESS_PWA_BANNER_ROUTES.some(
        (route) => pathname === route || pathname.startsWith(`${route}/`),
      ),
  );

  if (
    hidden ||
    standalone ||
    dismissed ||
    isOutfitStudioActive ||
    isSuppressedRoute ||
    (!deferredPrompt && !showIosHint)
  ) {
    return null;
  }

  const handleDismiss = () => {
    void triggerAtelierHaptic('selection');
    setDismissed(true);
    setDeferredPrompt(null);
    setShowIosHint(false);
    try {
      window.localStorage.setItem(PWA_DISMISS_STORAGE_KEY, String(Date.now()));
    } catch {
      // Ignore storage quota/privacy mode failures
    }
  };

  const handleInstall = async () => {
    if (!deferredPrompt || installing) {
      return;
    }
    setInstalling(true);
    void triggerAtelierHaptic('light');
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice?.outcome === 'accepted') {
        setStandalone(true);
      } else {
        handleDismiss();
      }
      setDeferredPrompt(null);
    } catch {
      setDeferredPrompt(null);
    } finally {
      setInstalling(false);
    }
  };

  return (
    <aside
      data-testid="pwa-install-banner"
      role="region"
      aria-label="Cài đặt ứng dụng TryVibe"
      className="fixed inset-x-4 bottom-[calc(4.5rem+var(--safe-bottom,0px))] z-[1030] mx-auto max-w-[440px] sm:inset-x-auto sm:left-1/2 sm:w-[440px] sm:-translate-x-1/2 min-[1025px]:bottom-[calc(1rem+var(--safe-bottom,0px))]"
    >
      <div className="flex items-center gap-3 rounded-xl border border-white/15 bg-[#111111]/95 px-3.5 py-3 text-[#FFFFFF] shadow-[0_22px_54px_-18px_rgba(17,17,17,0.55)] backdrop-blur-md">
        <div
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-white/20 bg-[#18181B] text-sm font-semibold tracking-[0.14em] text-[#FFFFFF]"
          aria-hidden="true"
        >
          TV
        </div>

        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold leading-tight tracking-[0.02em] text-[#FFFFFF]">
            TryVibe Fashion Store App
          </p>
          {deferredPrompt ? (
            <p className="mt-0.5 text-[11px] leading-snug text-white/75">
              Mở nhanh Phòng Phối Đồ &amp; Thử Đồ AI ngay trên màn hình chính.
            </p>
          ) : (
            <p className="mt-0.5 text-[11px] leading-snug text-white/75">
              Chạm <span className="font-semibold text-[#FFFFFF]">Chia sẻ</span>{' '}
              rồi chọn{' '}
              <span className="font-semibold text-[#FFFFFF]">
                &ldquo;Thêm vào MH chính&rdquo;
              </span>{' '}
              để cài đặt.
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {deferredPrompt ? (
            <button
              type="button"
              onClick={handleInstall}
              disabled={installing}
              className="cursor-pointer rounded-none bg-[#FFFFFF] px-3.5 py-1.5 text-[11px] font-semibold tracking-[0.12em] uppercase text-[#111111] transition-colors hover:bg-[#F5F5F5] disabled:cursor-wait disabled:opacity-70"
            >
              {installing ? 'Đang mở…' : 'Cài đặt'}
            </button>
          ) : null}

          <button
            type="button"
            onClick={handleDismiss}
            aria-label="Đóng thông báo cài đặt ứng dụng"
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-white/20 text-xs text-white/70 transition-colors hover:border-white/55 hover:text-[#FFFFFF]"
          >
            ✕
          </button>
        </div>
      </div>
    </aside>
  );
}
