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
  return {
    ended: false,
    days: Math.floor(diffSec / 86_400),
    hours: Math.floor((diffSec % 86_400) / 3_600),
    minutes: Math.floor((diffSec % 3_600) / 60),
    seconds: diffSec % 60,
  };
}

const pad2 = (val: number): string => String(Math.max(0, Math.floor(val))).padStart(2, '0');

function FourBoxClock({ parts, dark = true }: { parts: CountdownParts | null; dark?: boolean }) {
  const boxes = [
    { unit: 'NGÀY', val: parts ? pad2(parts.days) : '--' },
    { unit: 'GIỜ', val: parts ? pad2(parts.hours) : '--' },
    { unit: 'PHÚT', val: parts ? pad2(parts.minutes) : '--' },
    { unit: 'GIÂY', val: parts ? pad2(parts.seconds) : '--' },
  ] as const;

  return (
    <div
      data-testid="yame-4box-countdown"
      className="inline-flex items-center gap-1 whitespace-nowrap tabular-nums"
    >
      {boxes.map((box, idx) => (
        <div key={box.unit} className="inline-flex items-center gap-1">
          <div
            className={`flex min-w-[44px] flex-col items-center justify-center rounded-none border px-1.5 py-1 ${
              dark
                ? 'border-white/20 bg-[#000000] text-[#FFFFFF]'
                : 'border-[#DDDDDD] bg-[#FFFFFF] text-[#111111]'
            }`}
          >
            <span className="font-mono text-[13px] font-bold leading-none tabular-nums">
              {box.val}
            </span>
            <span
              className={`mt-0.5 text-[8.5px] font-semibold tracking-[0.08em] ${
                dark ? 'text-white/65' : 'text-[#666666]'
              }`}
            >
              {box.unit}
            </span>
          </div>
          {idx < 3 ? (
            <span className={dark ? 'font-mono text-xs text-white/45' : 'font-mono text-xs text-[#888888]'}>
              :
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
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
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const parts = nowMs === null ? null : computeCountdownParts(endsAt, nowMs);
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
        className={`rounded-none border border-[#1C2024] bg-[#1C2024] px-2.5 py-2 text-[#FFFFFF] ${className}`}
      >
        <div className="flex items-center justify-between gap-2 text-[10px]">
          <span className="inline-flex items-center gap-1 font-semibold uppercase tracking-[0.1em] text-[#FFFFFF]">
            <span className="h-1.5 w-1.5 bg-[#E60000]" aria-hidden="true" />
            {label}
            {discountPct ? ` −${discountPct}%` : ''}
          </span>
          <span className="font-mono text-[10.5px] font-semibold whitespace-nowrap tabular-nums text-[#FFFFFF]">
            {parts === null
              ? '--:--:--:--'
              : parts.ended
                ? 'Đã kết thúc'
                : `${pad2(parts.days)}:${pad2(parts.hours)}:${pad2(parts.minutes)}:${pad2(parts.seconds)}`}
          </span>
        </div>

        {hasQuota ? (
          <div className="mt-1.5">
            <div className="h-1.5 w-full overflow-hidden rounded-none bg-white/15">
              <div
                className="h-full bg-[#E60000] transition-all duration-500"
                style={{ width: `${Math.max(pctSold, safeSold > 0 ? 8 : 0)}%` }}
              />
            </div>
            <p className="mt-1 flex items-center justify-between text-[10px] text-white/80 tabular-nums">
              <span>
                {isSoldOut
                  ? 'Đã bán hết suất Flash Sale'
                  : `Đã bán ${safeSold}/${flashQuota}`}
              </span>
              <span className="font-mono text-[#FFFFFF]">{pctSold}%</span>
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
        className={`inline-flex flex-wrap items-center gap-3 rounded-none border border-[#1C2024] bg-[#1C2024] px-4 py-2.5 text-[#FFFFFF] ${className}`}
      >
        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-[#FFFFFF]">
          <span className="h-2 w-2 bg-[#E60000]" aria-hidden="true" />
          {parts?.ended ? 'Chương trình đã kết thúc' : `${label} · Kết thúc sau`}
        </span>
        {!parts?.ended ? <FourBoxClock parts={parts} dark /> : null}
      </div>
    );
  }

  return (
    <div
      data-testid="flash-sale-pdp-banner"
      className={`rounded-none border border-[#1C2024] bg-[#1C2024] p-4 text-[#FFFFFF] ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.16em] text-[#FFFFFF]">
            <span className="h-2 w-2 bg-[#E60000]" aria-hidden="true" />
            {label}
            {discountPct ? ` · Giảm ${discountPct}%` : ''}
          </p>
          {typeof flashPriceVnd === 'number' && flashPriceVnd > 0 ? (
            <div className="mt-1 flex items-baseline gap-2.5 whitespace-nowrap tabular-nums">
              <span className="text-2xl font-bold text-[#FFFFFF]">
                {FORMAT_VND(flashPriceVnd)}
              </span>
              {typeof originalPriceVnd === 'number' && originalPriceVnd > flashPriceVnd ? (
                <span className="text-sm text-white/55 line-through">
                  {FORMAT_VND(originalPriceVnd)}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex flex-col items-end gap-1">
          <p className="text-[10px] uppercase tracking-[0.14em] text-white/65">
            {parts?.ended ? 'Trạng thái' : 'Kết thúc sau'}
          </p>
          {parts?.ended ? (
            <span className="text-xs font-semibold uppercase text-white/80">
              Đã kết thúc
            </span>
          ) : (
            <FourBoxClock parts={parts} dark />
          )}
        </div>
      </div>

      {hasQuota ? (
        <div className="mt-3">
          <div className="flex items-center justify-between text-[11px] text-white/85 tabular-nums">
            <span>
              {isSoldOut
                ? 'Đã hết suất ưu đãi Flash Sale'
                : `Đã bán ${safeSold}/${flashQuota} suất giới hạn`}
            </span>
            <span className="font-mono text-[#FFFFFF]">{pctSold}%</span>
          </div>
          <div className="mt-1.5 h-2 w-full overflow-hidden rounded-none bg-white/15">
            <div
              className="h-full bg-[#E60000] transition-all duration-500"
              style={{ width: `${Math.max(pctSold, safeSold > 0 ? 6 : 0)}%` }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
