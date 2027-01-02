'use client';

import { useState, type ReactNode } from 'react';
import {
  formatHumanSkuDisplay,
  type HumanSkuDisplayMeta,
} from './procurement-utils';

export interface SkuVisualCellProps {
  skuId?: string | null;
  skuCode?: string | null;
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta>;
  compact?: boolean;
  subtitleExtra?: ReactNode;
}

export function SkuVisualCell({
  skuId,
  skuCode,
  skuLookupMap,
  compact = false,
  subtitleExtra,
}: SkuVisualCellProps) {
  const meta = formatHumanSkuDisplay(skuId, skuLookupMap, skuCode);
  const [failedThumbUrl, setFailedThumbUrl] = useState<string | null>(null);
  const showThumb =
    Boolean(meta.thumbnailUrl) && failedThumbUrl !== meta.thumbnailUrl;

  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <div
        className={`flex shrink-0 items-center justify-center overflow-hidden rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] ${
          compact ? 'h-[38px] w-[32px]' : 'h-[46px] w-[38px]'
        }`}
      >
        {showThumb ? (
          <img
            src={meta.thumbnailUrl!}
            alt={meta.productName || meta.title}
            loading="lazy"
            onError={() => setFailedThumbUrl(meta.thumbnailUrl)}
            className="h-full w-full object-cover"
          />
        ) : (
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            className="h-4 w-4 text-[var(--adm-text-muted)]"
          >
            <path d="M9 4.5a3 3 0 0 0 6 0l4.5 2.5-2 3.5-2.5-1V19a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1V9.5l-2.5 1-2-3.5L9 4.5Z" />
          </svg>
        )}
      </div>

      <div className="min-w-0 flex-1">
        <p
          title={meta.fullLabel}
          className="max-w-[260px] truncate text-xs font-semibold text-[var(--adm-text)]"
        >
          {meta.productName || meta.title}
        </p>
        <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10px]">
          {meta.colorName ? (
            <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-[var(--adm-border)] bg-[var(--adm-surface)] px-1.5 py-0 font-medium text-[var(--adm-text)]">
              {meta.colorHex ? (
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-full border border-black/15"
                  style={{ backgroundColor: meta.colorHex }}
                />
              ) : null}
              {meta.colorName}
            </span>
          ) : null}
          {meta.sizeCode ? (
            <span className="whitespace-nowrap rounded-full border border-[var(--adm-border)] bg-[var(--adm-surface)] px-1.5 py-0 font-mono font-semibold text-[var(--adm-text)]">
              Size {meta.sizeCode}
            </span>
          ) : null}
          <span className="whitespace-nowrap font-mono text-[var(--adm-text-muted)]">
            {meta.skuCode}
          </span>
          {subtitleExtra}
        </div>
      </div>
    </div>
  );
}
