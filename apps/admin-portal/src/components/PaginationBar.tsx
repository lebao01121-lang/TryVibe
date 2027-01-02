'use client';

import { useMemo } from 'react';
import {
  COMPACT_PAGE_SIZE_OPTIONS,
  DEFAULT_TABLE_PAGE_SIZE_OPTIONS,
} from '@/hooks/usePagination';

export interface PaginationBarProps {
  /** Current 1-based page */
  page: number;
  /** Number of rows per page */
  pageSize: number;
  /** Total count of matching items */
  totalItems: number;
  /** Callback when user selects another page */
  onPageChange: (page: number) => void;
  /** Optional callback when user changes page size */
  onPageSizeChange?: (pageSize: number) => void;
  /** Available page-size options for the selector */
  pageSizeOptions?: readonly number[];
  /** Vietnamese noun for items (default: "dòng") */
  itemLabel?: string;
  /** Disable controls while server-side fetch is in flight */
  loading?: boolean;
  /** Compact density for drawers, modals, and secondary cards */
  compact?: boolean;
  /** Extra classes on the outer container */
  className?: string;
  /** Hide bar when totalItems === 0 (default: true) */
  hideWhenEmpty?: boolean;
}

type PageToken = number | 'ellipsis-left' | 'ellipsis-right';

function buildPageTokens(currentPage: number, totalPages: number): PageToken[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, idx) => idx + 1);
  }
  if (currentPage <= 3) {
    return [1, 2, 3, 4, 5, 'ellipsis-right', totalPages];
  }
  if (currentPage >= totalPages - 2) {
    return [
      1,
      'ellipsis-left',
      totalPages - 4,
      totalPages - 3,
      totalPages - 2,
      totalPages - 1,
      totalPages,
    ];
  }
  return [
    1,
    'ellipsis-left',
    currentPage - 1,
    currentPage,
    currentPage + 1,
    'ellipsis-right',
    totalPages,
  ];
}

export function PaginationBar({
  page,
  pageSize,
  totalItems,
  onPageChange,
  onPageSizeChange,
  pageSizeOptions,
  itemLabel = 'dòng',
  loading = false,
  compact = false,
  className = '',
  hideWhenEmpty = true,
}: PaginationBarProps) {
  const safeTotal = Math.max(0, Math.floor(totalItems));
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const totalPages = Math.max(1, Math.ceil(safeTotal / safePageSize));
  const safePage = Math.min(Math.max(1, Math.floor(page)), totalPages);

  const normalizedOptions = useMemo<readonly number[]>(() => {
    const base =
      pageSizeOptions && pageSizeOptions.length > 0
        ? pageSizeOptions
        : compact
          ? COMPACT_PAGE_SIZE_OPTIONS
          : DEFAULT_TABLE_PAGE_SIZE_OPTIONS;
    const set = new Set<number>(base.filter((n) => Number.isFinite(n) && n > 0));
    set.add(safePageSize);
    return Array.from(set).sort((a, b) => a - b);
  }, [pageSizeOptions, compact, safePageSize]);

  const pageTokens = useMemo(
    () => buildPageTokens(safePage, totalPages),
    [safePage, totalPages],
  );

  if (hideWhenEmpty && safeTotal === 0) {
    return null;
  }

  const startItem = safeTotal === 0 ? 0 : (safePage - 1) * safePageSize + 1;
  const endItem = Math.min(safeTotal, safePage * safePageSize);

  return (
    <nav
      aria-label="Phân trang dữ liệu"
      className={`flex flex-wrap items-center justify-between gap-2.5 border-t border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] ${
        compact ? 'px-3 py-2 text-[11px]' : 'px-4 py-3 text-xs'
      } ${className}`}
    >
      <p className="adm-tabular text-[var(--adm-text-muted)]">
        Hiển thị{' '}
        <span className="font-semibold text-[var(--adm-text)]">
          {startItem.toLocaleString('vi-VN')}–{endItem.toLocaleString('vi-VN')}
        </span>{' '}
        / tổng{' '}
        <span className="font-semibold text-[var(--adm-text)]">
          {safeTotal.toLocaleString('vi-VN')}
        </span>{' '}
        {itemLabel}
      </p>

      <div className="flex flex-wrap items-center gap-2">
        {onPageSizeChange ? (
          <label className="inline-flex items-center gap-1.5 text-[var(--adm-text-muted)]">
            <span className="sr-only">Số mục mỗi trang</span>
            <select
              aria-label="Số mục mỗi trang"
              disabled={loading}
              value={safePageSize}
              onChange={(event) => {
                const next = Number(event.target.value);
                if (Number.isFinite(next) && next > 0) {
                  onPageSizeChange(next);
                }
              }}
              className={`adm-tabular rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] font-medium text-[var(--adm-text)] outline-none transition hover:border-[var(--adm-text)] focus:border-[var(--adm-text)] disabled:opacity-50 ${
                compact ? 'px-2.5 py-1 text-[11px]' : 'px-3 py-1 text-[11px]'
              }`}
            >
              {normalizedOptions.map((size) => (
                <option key={size} value={size}>
                  {size} / trang
                </option>
              ))}
            </select>
          </label>
        ) : null}

        <div className="inline-flex items-center gap-1">
          <button
            type="button"
            aria-label="Trang trước"
            disabled={loading || safePage <= 1}
            onClick={() => onPageChange(Math.max(1, safePage - 1))}
            className={`whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] font-medium text-[var(--adm-text)] transition hover:border-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)] disabled:cursor-not-allowed disabled:opacity-45 ${
              compact ? 'px-2.5 py-1 text-[11px]' : 'px-3 py-1 text-[11px]'
            }`}
          >
            ← Trước
          </button>

          <div className="hidden items-center gap-1 sm:inline-flex">
            {pageTokens.map((token) => {
              if (typeof token !== 'number') {
                return (
                  <span
                    key={token}
                    aria-hidden="true"
                    className="select-none px-1.5 text-[var(--adm-text-muted)]"
                  >
                    …
                  </span>
                );
              }
              const isActive = token === safePage;
              return (
                <button
                  key={token}
                  type="button"
                  disabled={loading}
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => onPageChange(token)}
                  className={`adm-tabular min-w-[28px] rounded-lg border font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
                    compact ? 'px-2 py-1 text-[11px]' : 'px-2.5 py-1 text-[11px]'
                  } ${
                    isActive
                      ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-2xs'
                      : 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)] hover:border-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                  }`}
                >
                  {token}
                </button>
              );
            })}
          </div>

          <span className="adm-tabular px-2 font-mono text-[11px] text-[var(--adm-text-muted)] sm:hidden">
            {safePage} / {totalPages}
          </span>

          <button
            type="button"
            aria-label="Trang sau"
            disabled={loading || safePage >= totalPages}
            onClick={() => onPageChange(Math.min(totalPages, safePage + 1))}
            className={`whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] font-medium text-[var(--adm-text)] transition hover:border-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)] disabled:cursor-not-allowed disabled:opacity-45 ${
              compact ? 'px-2.5 py-1 text-[11px]' : 'px-3 py-1 text-[11px]'
            }`}
          >
            Sau →
          </button>
        </div>
      </div>
    </nav>
  );
}
