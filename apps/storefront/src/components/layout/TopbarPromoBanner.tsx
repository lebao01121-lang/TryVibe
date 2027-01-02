'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';

interface ActiveTopbarBanner {
  id: string;
  placement?: string;
  title: string;
  message?: string | null;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  ctaHref?: string | null;
  bgColorHex?: string | null;
  backgroundColor?: string | null;
  textColorHex?: string | null;
  textColor?: string | null;
  dismissible?: boolean;
  isActive?: boolean;
}

function safeRelativeHref(raw?: string | null): string | null {
  const s = (raw ?? '').trim();
  return s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/api') ? s : null;
}

export function TopbarPromoBanner() {
  const [banner, setBanner] = useState<ActiveTopbarBanner | null>(null);
  const [dismissedId, setDismissedId] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void apiFetch<ActiveTopbarBanner[] | { items?: ActiveTopbarBanner[] }>(
      '/bff/v1/storefront/promo-banners/active?placement=TOPBAR_ANNOUNCEMENT',
    ).then((res) => {
      if (!alive || !res.ok || !res.data) return;
      const list = Array.isArray(res.data) ? res.data : (res.data.items ?? []);
      const hit = list.find(
        (b) => b && b.isActive !== false && (!b.placement || b.placement === 'TOPBAR_ANNOUNCEMENT'),
      );
      if (hit) setBanner(hit);
    });
    return () => { alive = false; };
  }, []);

  if (!banner || dismissedId === banner.id) return null;
  const href = safeRelativeHref(banner.ctaUrl ?? banner.ctaHref);
  return (
    <div
      data-testid="storefront-topbar-promo-banner"
      style={{
        backgroundColor: banner.bgColorHex || banner.backgroundColor || '#1C1410',
        color: banner.textColorHex || banner.textColor || '#FBF7EF',
      }}
      className="flex min-h-[32px] w-full items-center justify-center gap-3 px-4 py-1 text-[11.5px] font-medium"
    >
      <span className="truncate">{banner.message ? `${banner.title} — ${banner.message}` : banner.title}</span>
      {href && banner.ctaLabel && (
        <Link href={href} className="shrink-0 underline underline-offset-2 hover:opacity-85">
          {banner.ctaLabel}
        </Link>
      )}
      {banner.dismissible !== false && (
        <button
          type="button"
          onClick={() => setDismissedId(banner.id)}
          aria-label="Đóng thông báo ưu đãi"
          className="ml-1 inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center opacity-75 hover:opacity-100"
        >
          ×
        </button>
      )}
    </div>
  );
}
