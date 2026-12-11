'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface UsePaginationOptions {
  /** Initial number of items per page. Defaults to 12. */
  initialPageSize?: number;
  /** Initial 1-based page number. Defaults to 1. */
  initialPage?: number;
  /**
   * Optional list of filter/search/sort/tab dependencies.
   * Whenever any value in this array changes, `page` automatically resets to 1.
   */
  resetDeps?: readonly unknown[];
}

export interface UsePaginationResult<T> {
  /** Current 1-based page number (always clamped to [1, totalPages]). */
  page: number;
  /** Current page size (items per page). */
  pageSize: number;
  /** Total number of items across all pages. */
  totalItems: number;
  /** Total number of pages (always >= 1). */
  totalPages: number;
  /** 1-based index of the first item on the current page (0 when empty). */
  startItem: number;
  /** 1-based index of the last item on the current page (0 when empty). */
  endItem: number;
  /** Sliced items for the current page. */
  pageItems: T[];
  /** Update the current page (clamped to [1, totalPages]). */
  setPage: (nextPage: number) => void;
  /** Update page size and reset to page 1. */
  setPageSize: (nextPageSize: number) => void;
  /** Reset back to page 1. */
  resetPage: () => void;
}

/**
 * Reusable client-side pagination hook for TryVibe Storefront.
 * - Automatically resets to page 1 when `resetDeps` (filters, search, sort, tab) change.
 * - Automatically clamps `page <= totalPages` whenever `items.length` shrinks so users never land on an empty page.
 */
export function usePagination<T>(
  items: readonly T[],
  options: UsePaginationOptions = {},
): UsePaginationResult<T> {
  const {
    initialPageSize = 12,
    initialPage = 1,
    resetDeps = [],
  } = options;

  const [rawPage, setRawPage] = useState<number>(
    Number.isFinite(initialPage) && initialPage >= 1 ? Math.floor(initialPage) : 1,
  );
  const [pageSize, setPageSizeState] = useState<number>(
    Number.isFinite(initialPageSize) && initialPageSize >= 1
      ? Math.floor(initialPageSize)
      : 12,
  );

  const totalItems = items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const page = Math.min(Math.max(1, rawPage), totalPages);

  // Sync internal page state if list shrunk beneath current page
  useEffect(() => {
    if (rawPage > totalPages) {
      setRawPage(totalPages);
    }
  }, [rawPage, totalPages]);

  // Reset to page 1 whenever any dependency in `resetDeps` changes (skipping initial mount)
  const resetDepsKey = resetDeps
    .map((dep) => {
      if (dep === null) return 'null';
      if (dep === undefined) return 'undefined';
      if (typeof dep === 'object') {
        try {
          return JSON.stringify(dep);
        } catch {
          return String(dep);
        }
      }
      return `${typeof dep}:${String(dep)}`;
    })
    .join('\u0001');

  const prevResetKeyRef = useRef<string>(resetDepsKey);
  useEffect(() => {
    if (prevResetKeyRef.current !== resetDepsKey) {
      prevResetKeyRef.current = resetDepsKey;
      setRawPage(1);
    }
  }, [resetDepsKey]);

  const setPage = useCallback(
    (nextPage: number) => {
      const normalized = Number.isFinite(nextPage) ? Math.floor(nextPage) : 1;
      setRawPage(Math.min(Math.max(1, normalized), totalPages));
    },
    [totalPages],
  );

  const setPageSize = useCallback((nextPageSize: number) => {
    const normalized =
      Number.isFinite(nextPageSize) && nextPageSize >= 1
        ? Math.floor(nextPageSize)
        : 12;
    setPageSizeState(normalized);
    setRawPage(1);
  }, []);

  const resetPage = useCallback(() => {
    setRawPage(1);
  }, []);

  const pageItems = useMemo(() => {
    if (totalItems === 0) return [] as T[];
    const startIdx = (page - 1) * pageSize;
    return items.slice(startIdx, startIdx + pageSize);
  }, [items, page, pageSize, totalItems]);

  const startItem = totalItems === 0 ? 0 : (page - 1) * pageSize + 1;
  const endItem = totalItems === 0 ? 0 : Math.min(totalItems, page * pageSize);

  return {
    page,
    pageSize,
    totalItems,
    totalPages,
    startItem,
    endItem,
    pageItems,
    setPage,
    setPageSize,
    resetPage,
  };
}
