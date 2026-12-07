'use client';

import { useEffect, useState } from 'react';
import { FORMAT_VND } from '@/lib/catalog-data';

export interface FlashSaleOverlayInfo {
  flashSaleId?: string;
  title?: string;
  endsAt: string;
  startsAt?: string;
  flashPriceVnd?: number;
  originalPriceVnd?: number;
  flashQuota: number;
  soldQty: number;
}

export interface FlashSaleCountdownProps {
  endsAt: string;
  flashQuota?: number;
  soldQty?: number;
  flashPriceVnd?: number;
  originalPriceVnd?: number;
  label?: string;
  variant?: 'compact' | 'card' | 'hero';
  className?: string;
}

export interface CountdownParts {
  ended: boolean;
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
}

export function computeCountdownParts(endsAtIso: string, nowMs: number): CountdownParts {
  const endMs = Date.parse(endsAtIso);
  if (!Number.isFinite(endMs) || endMs <= nowMs) {
    return { ended: true, days: 0, hours: 0, minutes: 0, seconds: 0 };
  }
  const diffSec = Math.floor((endMs - nowMs) / 1000);
  const days = Math.floor(diffSec / 86_400);
  const hours = Math.floor((diffSec % 86_400) / 3_600);
  const minutes = Math.floor((diffSec % 3_600) / 60);
  const seconds = diffSec % 60;
  return { ended: false, days, hours, minutes, seconds };
}

function pad2(val: number): string {
  return String(Math.max(0, Math.floor(val))).padStart(2, '0');
}

export function FlashSaleCountdown({
  endsAt,
  flashQuota,
  soldQty,
  flashPriceVnd,
  originalPriceVnd,
  label = 'Flash Sale',
  variant = 'card',
  className = '',
}: FlashSaleCountdownProps) {
  const [nowMs, setNowMs] = useState<number | null>(null);

  useEffect(() => {
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const parts =
    nowMs === null ? null : computeCountdownParts(endsAt, nowMs);
  const hasQuota =
    typeof flashQuota === 'number' && Number.isFinite(flashQuota) && flashQuota > 0;
  const safeSold =
    typeof soldQty === 'number' && Number.isFinite(soldQty)
      ? Math.max(0, Math.min(flashQuota ?? soldQty, Math.floor(soldQty)))
      : 0;
  const pctSold = hasQuota
    ? Math.min(100, Math.round((safeSold / flashQuota!) * 100))
    : 0;
  const isSoldOut = hasQuota && safeSold >= flashQuota!;

  const discountPct =
    typeof flashPriceVnd === 'number' &&
    typeof originalPriceVnd === 'number' &&
    originalPriceVnd > flashPriceVnd &&
    originalPriceVnd > 0
      ? Math.round(((originalPriceVnd - flashPriceVnd) / originalPriceVnd) * 100)
      : null;

  if (variant === 'compact') {
    return (
      <div
        data-testid="flash-sale-compact-badge"
        className={`rounded-2xl border border-[#B08A4A]/50 bg-[#1C1410]/94 px-2.5 py-2 text-[#FBF7EF] shadow-sm ${className}`}
      >
        <div className="flex items-center justify-between gap-2 text-[10px]">
          <span className="inline-flex items-center gap-1 font-medium uppercase tracking-[0.14em] text-[#EBCF8F]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#EBCF8F]" aria-hidden="true" />
            {label}
            {discountPct ? ` −${discountPct}%` : ''}
          </span>
          <span className="font-mono text-[10.5px] font-semibold text-[#FBF7EF]">
            {parts === null
              ? '--:--:--'
              : parts.ended
                ? 'Đã kết thúc'
                : parts.days > 0
                  ? `${parts.days}n ${pad2(parts.hours)}:${pad2(parts.minutes)}:${pad2(parts.seconds)}`
                  : `${pad2(parts.hours)}:${pad2(parts.minutes)}:${pad2(parts.seconds)}`}
          </span>
        </div>

        {hasQuota ? (
          <div className="mt-1.5">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#FBF7EF]/15">
              <div
                className="h-full rounded-full bg-gradient-to-r from-[#B08A4A] to-[#EBCF8F] transition-all duration-500"
                style={{ width: `${Math.max(pctSold, safeSold > 0 ? 8 : 0)}%` }}
              />
            </div>
            <p className="mt-1 flex items-center justify-between text-[10px] text-[#FBF7EF]/80">
              <span>
                {isSoldOut
                  ? 'Đã bán hết suất Flash Sale'
                  : `Đã bán ${safeSold}/${flashQuota}`}
              </span>
              <span className="font-mono text-[#EBCF8F]">{pctSold}%</span>
            </p>
          </div>
        ) : null}
      </div>
    );
  }

  if (variant === 'hero') {
    return (
      <div
        data-testid="flash-sale-hero-countdown"
        className={`inline-flex flex-wrap items-center gap-3 rounded-2xl border border-[#EBCF8F]/40 bg-[#1C1410]/90 px-4 py-3 text-[#FBF7EF] backdrop-blur-md ${className}`}
      >
        <span className="text-[11px] font-medium uppercase tracking-[0.2em] text-[#EBCF8F]">
          {parts?.ended ? 'Chương trình đã kết thúc' : `${label} · Kết thúc sau`}
        </span>
        {!parts?.ended ? (
          <div className="flex items-center gap-1.5 font-mono text-sm font-semibold">
            {parts && parts.days > 0 ? (
              <span className="rounded-lg border border-[#EBCF8F]/30 bg-[#2A1E17] px-2.5 py-1 text-[#EBCF8F]">
                {pad2(parts.days)}d
              </span>
            ) : null}
            <span className="rounded-lg border border-[#EBCF8F]/30 bg-[#2A1E17] px-2.5 py-1 text-[#EBCF8F]">
              {parts ? pad2(parts.hours) : '--'}
            </span>
            <span className="text-[#B08A4A]">:</span>
            <span className="rounded-lg border border-[#EBCF8F]/30 bg-[#2A1E17] px-2.5 py-1 text-[#EBCF8F]">
              {parts ? pad2(parts.minutes) : '--'}
            </span>
            <span className="text-[#B08A4A]">:</span>
            <span className="rounded-lg border border-[#EBCF8F]/30 bg-[#2A1E17] px-2.5 py-1 text-[#EBCF8F]">
              {parts ? pad2(parts.seconds) : '--'}
            </span>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      data-testid="flash-sale-pdp-banner"
      className={`rounded-2xl border border-[#B08A4A]/50 bg-gradient-to-r from-[#1C1410] via-[#2A1E17] to-[#1C1410] p-4 text-[#FBF7EF] shadow-md ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.2em] text-[#EBCF8F]">
            <span className="h-2 w-2 rounded-full bg-[#EBCF8F]" aria-hidden="true" />
            {label}
            {discountPct ? ` · Giảm ${discountPct}%` : ''}
          </p>
          {typeof flashPriceVnd === 'number' && flashPriceVnd > 0 ? (
            <div className="mt-1 flex items-baseline gap-2.5">
              <span className="font-editorial text-2xl font-medium text-[#EBCF8F]">
                {FORMAT_VND(flashPriceVnd)}
              </span>
              {typeof originalPriceVnd === 'number' && originalPriceVnd > flashPriceVnd ? (
                <span className="font-editorial text-sm text-[#FBF7EF]/55 line-through">
                  {FORMAT_VND(originalPriceVnd)}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="text-right">
          <p className="text-[10px] uppercase tracking-[0.16em] text-[#FBF7EF]/65">
            {parts?.ended ? 'Trạng thái' : 'Kết thúc sau'}
          </p>
          <p className="mt-0.5 font-mono text-sm font-semibold text-[#EBCF8F]">
            {parts === null
              ? '-- : -- : --'
              : parts.ended
                ? 'Đã kết thúc'
                : parts.days > 0
                  ? `${parts.days} ngày ${pad2(parts.hours)}:${pad2(parts.minutes)}:${pad2(parts.seconds)}`
                  : `${pad2(parts.hours)} : ${pad2(parts.minutes)} : ${pad2(parts.seconds)}`}
          </p>
        </div>
      </div>

      {hasQuota ? (
        <div className="mt-3">
          <div className="flex items-center justify-between text-[11px] text-[#FBF7EF]/85">
            <span>
              {isSoldOut
                ? 'Đã hết suất ưu đãi Flash Sale'
                : `Đã bán ${safeSold}/${flashQuota} suất giới hạn`}
            </span>
            <span className="font-mono text-[#EBCF8F]">{pctSold}%</span>
          </div>
          <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-[#FBF7EF]/15">
            <div
              className="h-full rounded-full bg-gradient-to-r from-[#B08A4A] to-[#EBCF8F] transition-all duration-500"
              style={{ width: `${Math.max(pctSold, safeSold > 0 ? 6 : 0)}%` }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
