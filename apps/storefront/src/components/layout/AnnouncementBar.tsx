'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/lib/api-client';

const DISMISSED_STORAGE_KEY = 'tv_dismissed_promo_banners_v1';

export interface ActivePromoBannerView {
  id: string;
  placement?: string;
  title?: string;
  message?: string;
  subtitle?: string | null;
  badgeText?: string | null;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  bgColorHex?: string | null;
  textColorHex?: string | null;
  bgHex?: string | null;
  textHex?: string | null;
  dismissible?: boolean;
  startsAt?: string | null;
  endsAt?: string | null;
  priority?: number;
  isActive?: boolean;
}

function readDismissedIds(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.sessionStorage.getItem(DISMISSED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveDismissedId(id: string): void {
  if (typeof window === 'undefined') return;
  try {
    const existing = readDismissedIds();
    if (!existing.includes(id)) {
      window.sessionStorage.setItem(
        DISMISSED_STORAGE_KEY,
        JSON.stringify([...existing, id]),
      );
    }
  } catch {
    // Ignore sessionStorage restrictions
  }
}

function extractBanners(payload: unknown): ActivePromoBannerView[] {
  if (Array.isArray(payload)) {
    return payload as ActivePromoBannerView[];
  }
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    const list = rec.items ?? rec.banners ?? rec.data;
    if (Array.isArray(list)) {
      return list as ActivePromoBannerView[];
    }
  }
  return [];
}

export function AnnouncementBar() {
  const [banners, setBanners] = useState<ActivePromoBannerView[]>([]);
  const [dismissedIds, setDismissedIds] = useState<string[]>([]);
  const [activeIdx, setActiveIdx] = useState(0);

  useEffect(() => {
    setDismissedIds(readDismissedIds());

    let cancelled = false;
    void apiFetch<unknown>('/bff/v1/storefront/promo-banners/active', {
      skipAuthRefresh: true,
      timeoutMs: 3500,
    }).then((res) => {
      if (cancelled || !res.ok || !res.data) return;
      const nowMs = Date.now();
      const raw = extractBanners(res.data);
      const topbars = raw
        .filter((b) => {
          if (!b || !b.id) return false;
          if (b.isActive === false) return false;
          if (b.placement && b.placement !== 'TOPBAR_ANNOUNCEMENT') return false;
          if (b.startsAt && Date.parse(b.startsAt) > nowMs) return false;
          if (b.endsAt && Date.parse(b.endsAt) < nowMs) return false;
          return Boolean((b.title || b.message || '').trim());
        })
        .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
      setBanners(topbars);
    });

    return () => {
      cancelled = true;
    };
  }, []);

  const visibleBanners = useMemo(
    () => banners.filter((b) => !dismissedIds.includes(b.id)),
    [banners, dismissedIds],
  );

  const activeBanner =
    visibleBanners.length > 0
      ? visibleBanners[activeIdx % visibleBanners.length]
      : null;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement.style.setProperty(
      '--announcement-h',
      activeBanner ? '36px' : '0px',
    );
    return () => {
      document.documentElement.style.setProperty('--announcement-h', '0px');
    };
  }, [activeBanner]);

  useEffect(() => {
    if (visibleBanners.length <= 1) return undefined;
    const timer = window.setInterval(() => {
      setActiveIdx((prev) => (prev + 1) % visibleBanners.length);
    }, 8000);
    return () => window.clearInterval(timer);
  }, [visibleBanners.length]);

  if (!activeBanner) {
    return null;
  }

  const copy = (activeBanner.message || activeBanner.title || '').trim();
  const ctaUrl = activeBanner.ctaUrl?.trim() || '/khuyen-mai';
  const ctaLabel = activeBanner.ctaLabel?.trim() || 'Khám phá ngay';
  const isExternal = /^https?:\/\//i.test(ctaUrl);

  const handleDismiss = () => {
    saveDismissedId(activeBanner.id);
    setDismissedIds((prev) =>
      prev.includes(activeBanner.id) ? prev : [...prev, activeBanner.id],
    );
  };

  return (
    <div
      data-testid="storefront-announcement-bar"
      role="region"
      aria-label="Thông báo ưu đãi TryVibe"
      style={{
        backgroundColor: activeBanner.bgColorHex || activeBanner.bgHex || '#1C1410',
        color: activeBanner.textColorHex || activeBanner.textHex || '#EBCF8F',
      }}
      className="fixed top-0 right-0 left-0 z-[72] flex h-9 items-center justify-between border-b border-[#B08A4A]/35 px-4 text-[11px] tracking-[0.06em]"
    >
      <div className="hidden w-7 sm:block" aria-hidden="true" />

      <div className="flex min-w-0 flex-1 items-center justify-center gap-2.5 truncate px-2 text-center">
        {activeBanner.badgeText ? (
          <span className="hidden shrink-0 rounded-full bg-[#B08A4A] px-2 py-0.5 text-[9.5px] font-semibold uppercase tracking-[0.12em] text-[#1C1410] sm:inline-block">
            {activeBanner.badgeText}
          </span>
        ) : null}
        <span className="truncate font-medium">{copy}</span>
        {ctaUrl ? (
          isExternal ? (
            <a
              href={ctaUrl}
              target="_blank"
              rel="noreferrer"
              className="shrink-0 rounded-full border border-current/45 px-2.5 py-0.5 text-[10px] font-medium uppercase tracking-[0.14em] transition-opacity hover:opacity-80"
            >
              {ctaLabel} →
            </a>
          ) : (
            <Link
              href={ctaUrl}
              className="shrink-0 rounded-full border border-current/45 px-2.5 py-0.5 text-[10px] font-medium uppercase tracking-[0.14em] transition-opacity hover:opacity-80"
            >
              {ctaLabel} →
            </Link>
          )
        ) : null}
      </div>

      <button
        type="button"
        onClick={handleDismiss}
        aria-label="Ẩn thanh thông báo ưu đãi"
        data-testid="announcement-bar-dismiss"
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-sm leading-none opacity-75 transition-opacity hover:opacity-100"
      >
        ×
      </button>
    </div>
  );
}
