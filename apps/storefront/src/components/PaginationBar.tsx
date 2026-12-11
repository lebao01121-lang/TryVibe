'use client';

import { useMemo, type RefObject } from 'react';

export interface PaginationBarProps {
  /** Current 1-based page number. */
  page: number;
  /** Total number of pages (>= 1). */
  totalPages: number;
  /** Total number of items across all pages. */
  totalItems: number;
  /** Current page size (items per page). */
  pageSize: number;
  /** Callback when user navigates to another page. */
  onPageChange: (nextPage: number) => void;
  /** Optional callback when user selects a different page size. */
  onPageSizeChange?: (nextPageSize: number) => void;
  /** Allowed page-size choices when `onPageSizeChange` is provided. */
  pageSizeOptions?: readonly number[];
  /** Unit label displayed in summary (e.g. "thiết kế", "đơn hàng", "đánh giá"). */
  itemLabel?: string;
  /** Optional element ref to scroll smoothly into view when changing pages. */
  scrollTargetRef?: RefObject<HTMLElement | null>;
  /** Visual surface theme: light Atelier parchment (default) or dark Atelier studio. */
  tone?: 'light' | 'dark';
  /** Compact density for drawers, modals, and secondary panels. */
  compact?: boolean;
  /**
   * When true (default), hides the bar if there is only 1 page and no page-size
   * choice would split the current item count into multiple pages.
   * Pass `alwaysShow` to always display the summary & page-size bar when `totalItems > 0`.
   */
  alwaysShow?: boolean;
  /** Accessible navigation label. */
  ariaLabel?: string;
  /** Optional data-testid attribute. */
  testId?: string;
  /** Optional custom data-testid for the Previous button. */
  prevTestId?: string;
  /** Optional custom data-testid for the Next button. */
  nextTestId?: string;
  /** Optional extra wrapper classes. */
  className?: string;
}

type PageToken = number | 'ellipsis-left' | 'ellipsis-right';

function buildPageTokens(currentPage: number, totalPages: number): PageToken[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, idx) => idx + 1);
  }

  const tokens: PageToken[] = [1];
  const windowStart = Math.max(2, currentPage - 1);
  const windowEnd = Math.min(totalPages - 1, currentPage + 1);

  if (windowStart > 2) {
    tokens.push('ellipsis-left');
  }

  for (let p = windowStart; p <= windowEnd; p += 1) {
    tokens.push(p);
  }

  if (windowEnd < totalPages - 1) {
    tokens.push('ellipsis-right');
  }

  tokens.push(totalPages);
  return tokens;
}

/**
 * Unified TryVibe Storefront PaginationBar.
 * Matches TryVibe luxury aesthetic (#FBF7EF cream, #1C1410 espresso, #B08A4A / #8A672C antique gold)
 * and supports a dark studio variant for Virtual Try-On / dark drawers.
 */
export function PaginationBar({
  page,
  totalPages,
  totalItems,
  pageSize,
  onPageChange,
  onPageSizeChange,
  pageSizeOptions,
  itemLabel = 'mục',
  scrollTargetRef,
  tone = 'light',
  compact = false,
  alwaysShow = false,
  ariaLabel = 'Phân trang danh sách',
  testId,
  prevTestId,
  nextTestId,
  className = '',
}: PaginationBarProps) {
  const safeTotalPages = Math.max(1, totalPages);
  const safePage = Math.min(Math.max(1, page), safeTotalPages);

  const tokens = useMemo(
    () => buildPageTokens(safePage, safeTotalPages),
    [safePage, safeTotalPages],
  );

  const normalizedOptions = useMemo(() => {
    if (!onPageSizeChange || !pageSizeOptions || pageSizeOptions.length === 0) {
      return [];
    }
    const set = new Set<number>(pageSizeOptions.filter((n) => Number.isFinite(n) && n > 0));
    set.add(pageSize);
    return Array.from(set).sort((a, b) => a - b);
  }, [onPageSizeChange, pageSize, pageSizeOptions]);

  if (totalItems <= 0) {
    return null;
  }

  const minOption = normalizedOptions[0] ?? pageSize;
  const shouldRender =
    alwaysShow ||
    safeTotalPages > 1 ||
    (normalizedOptions.length > 1 && totalItems > minOption);

  if (!shouldRender) {
    return null;
  }

  const startItem = (safePage - 1) * pageSize + 1;
  const endItem = Math.min(totalItems, safePage * pageSize);

  const scrollIntoViewIfNeeded = () => {
    const target = scrollTargetRef?.current;
    if (!target || typeof window === 'undefined') return;
    const prefersReduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({
      behavior: prefersReduced ? 'auto' : 'smooth',
      block: 'start',
    });
  };

  const handleGoToPage = (nextPage: number) => {
    const clamped = Math.min(Math.max(1, nextPage), safeTotalPages);
    if (clamped === safePage) return;
    onPageChange(clamped);
    scrollIntoViewIfNeeded();
  };

  const handleChangePageSize = (nextSize: number) => {
    if (!onPageSizeChange || nextSize === pageSize) return;
    onPageSizeChange(nextSize);
    scrollIntoViewIfNeeded();
  };

  const isDark = tone === 'dark';

  const containerBorder = isDark
    ? 'border-t border-[#B08A4A]/25 text-[#FBF7EF]/80'
    : 'border-t border-[#B08A4A]/25 text-[#6B5B4C]';

  const strongText = isDark ? 'text-[#EBCF8F]' : 'text-[#1C1410]';

  const navBtnClass = isDark
    ? 'inline-flex items-center justify-center rounded-full border border-[#B08A4A]/40 bg-[#1C1410] text-[#FBF7EF] transition-colors hover:border-[#EBCF8F] hover:text-[#EBCF8F] disabled:cursor-not-allowed disabled:opacity-35'
    : 'inline-flex items-center justify-center rounded-full border border-[#B08A4A]/40 bg-white text-[#1C1410] transition-colors hover:border-[#8A672C] hover:bg-[#FBF7EF] disabled:cursor-not-allowed disabled:opacity-40';

  const pageActiveClass = isDark
    ? 'bg-[#EBCF8F] font-semibold text-[#1C1410] shadow-xs'
    : 'bg-[#1C1410] font-semibold text-[#EBCF8F] shadow-xs';

  const pageIdleClass = isDark
    ? 'border border-[#B08A4A]/35 bg-[#17110E] text-[#FBF7EF]/85 hover:border-[#EBCF8F] hover:text-[#EBCF8F]'
    : 'border border-[#B08A4A]/35 bg-white text-[#2B2019] hover:border-[#8A672C] hover:bg-[#FBF7EF]';

  const selectClass = isDark
    ? 'rounded-full border border-[#B08A4A]/40 bg-[#17110E] px-2.5 py-1 font-mono text-[11px] text-[#EBCF8F] outline-none focus:border-[#EBCF8F]'
    : 'rounded-full border border-[#B08A4A]/40 bg-white px-3 py-1 font-mono text-xs text-[#1C1410] outline-none focus:border-[#8A672C]';

  return (
    <nav
      aria-label={ariaLabel}
      data-testid={testId}
      className={`flex flex-wrap items-center justify-between gap-3 ${
        compact ? 'mt-3 pt-3 text-[11px]' : 'mt-8 pt-5 text-xs'
      } ${containerBorder} ${className}`}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="tabular-nums">
          Hiển thị{' '}
          <strong className={`font-mono font-semibold ${strongText}`}>
            {startItem.toLocaleString('vi-VN')}–{endItem.toLocaleString('vi-VN')}
          </strong>{' '}
          / tổng{' '}
          <strong className={`font-mono font-semibold ${strongText}`}>
            {totalItems.toLocaleString('vi-VN')}
          </strong>{' '}
          {itemLabel}
        </p>

        {normalizedOptions.length > 1 && onPageSizeChange ? (
          <label className="inline-flex items-center gap-1.5">
            <span className="sr-only">Số {itemLabel} mỗi trang</span>
            <select
              aria-label={`Số ${itemLabel} mỗi trang`}
              value={pageSize}
              onChange={(event) => handleChangePageSize(Number(event.target.value))}
              className={selectClass}
            >
              {normalizedOptions.map((opt) => (
                <option key={opt} value={opt}>
                  {opt} / trang
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>

      {safeTotalPages > 1 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={safePage <= 1}
            onClick={() => handleGoToPage(safePage - 1)}
            data-testid={prevTestId ?? (testId ? `${testId}-prev` : undefined)}
            aria-label="Trang trước"
            className={`${navBtnClass} ${
              compact ? 'px-2.5 py-1 text-[11px]' : 'px-3.5 py-1.5 text-xs'
            } whitespace-nowrap`}
          >
            ← {compact ? 'Trước' : 'Trang trước'}
          </button>

          {tokens.map((token) => {
            if (typeof token !== 'number') {
              return (
                <span
                  key={token}
                  aria-hidden="true"
                  className={`px-1 font-mono ${isDark ? 'text-[#FBF7EF]/50' : 'text-[#7A6A5B]'}`}
                >
                  …
                </span>
              );
            }

            const isCurrent = token === safePage;
            return (
              <button
                key={token}
                type="button"
                aria-current={isCurrent ? 'page' : undefined}
                onClick={() => handleGoToPage(token)}
                className={`inline-flex items-center justify-center rounded-full font-mono tabular-nums transition-colors ${
                  compact
                    ? 'h-7 min-w-7 px-2 text-[11px]'
                    : 'h-8 min-w-8 px-2.5 text-xs'
                } ${isCurrent ? pageActiveClass : pageIdleClass}`}
              >
                {token}
              </button>
            );
          })}

          <button
            type="button"
            disabled={safePage >= safeTotalPages}
            onClick={() => handleGoToPage(safePage + 1)}
            data-testid={nextTestId ?? (testId ? `${testId}-next` : undefined)}
            aria-label="Trang sau"
            className={`${navBtnClass} ${
              compact ? 'px-2.5 py-1 text-[11px]' : 'px-3.5 py-1.5 text-xs'
            } whitespace-nowrap`}
          >
            {compact ? 'Sau' : 'Trang sau'} →
          </button>
        </div>
      ) : null}
    </nav>
  );
}
